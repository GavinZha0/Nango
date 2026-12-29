// Control-plane discovery hub & executor registry for external agent endpoints.
import {
  makeExternalAgentKey,
  parseExternalAgentKey,
  type DiscoveredExternalAgent,
  type Executor,
  type ExternalEndpointConfig,
  type ExternalEndpointHealth,
  type ExternalRunRef,
} from "@nango/shared";
import { discoverA2aEndpoint } from "./a2a/discovery.js";
import { A2aExecutor } from "./a2a/executor.js";
import { AguiExecutor } from "./agui/executor.js";
import { CliExecutor } from "./cli/executor.js";
import { RestExecutor, discoverRestEndpoint } from "./rest/executor.js";
import { assertSafeOutboundUrl } from "@nango/kernel";
import { resolveTemplateUrl } from "./shared/url.js";

const DISCOVERY_TIMEOUT_MS = 15_000;

export interface ExternalAgentHubOptions {
  getEndpoints: () => ExternalEndpointConfig[];
  resolveHeaders: (
    credentialRef: string | undefined,
    userId?: string,
  ) => Promise<Record<string, string>>;
  getSessionMessages?: (sessionId: string) => Array<{ role: string; content: string }>;
  getLastExternalRef?: (taskId: string) => ExternalRunRef | null;
  getLastSessionExternalRef?: (sessionId: string, agentId: string) => ExternalRunRef | null;
  isHostCliEnabled?: () => boolean;
  defaultWorkingDir?: string;
  redact?: (text: string) => string;
  fetchImpl?: typeof fetch;
}

export class ExternalAgentHub {
  private readonly opts: ExternalAgentHubOptions;
  private readonly agentsByEndpoint = new Map<string, DiscoveredExternalAgent[]>();
  private readonly healthByEndpoint = new Map<string, ExternalEndpointHealth>();
  readonly a2a: A2aExecutor;
  readonly agui: AguiExecutor;
  readonly rest: RestExecutor;
  readonly cli: CliExecutor;

  constructor(opts: ExternalAgentHubOptions) {
    this.opts = opts;
    const getEndpoint = (id: string) => this.opts.getEndpoints().find((e) => e.id === id);
    const getDiscoveredAgent = (key: string) => this.getAgent(key);

    this.a2a = new A2aExecutor({
      getEndpoint,
      getDiscoveredAgent,
      resolveHeaders: opts.resolveHeaders,
      getLastExternalRef: opts.getLastExternalRef,
      getLastSessionExternalRef: opts.getLastSessionExternalRef,
      redact: opts.redact,
      fetchImpl: opts.fetchImpl,
    });
    this.agui = new AguiExecutor({
      getEndpoint,
      resolveHeaders: opts.resolveHeaders,
      getSessionMessages: opts.getSessionMessages,
      redact: opts.redact,
      fetchImpl: opts.fetchImpl,
    });
    this.rest = new RestExecutor({
      getEndpoint,
      resolveHeaders: opts.resolveHeaders,
      getLastExternalRef: opts.getLastExternalRef,
      getLastSessionExternalRef: opts.getLastSessionExternalRef,
      redact: opts.redact,
      fetchImpl: opts.fetchImpl,
    });
    this.cli = new CliExecutor({
      getEndpoint,
      getLastSessionExternalRef: opts.getLastSessionExternalRef,
      isHostCliEnabled: opts.isHostCliEnabled,
      defaultWorkingDir: opts.defaultWorkingDir,
      redact: opts.redact,
    });
  }

  getExecutors(): Executor[] {
    return [this.a2a, this.agui, this.rest, this.cli];
  }

  resolveExecutorKind(agentId: string): string | null {
    const parsed = parseExternalAgentKey(agentId);
    if (!parsed) return null;
    const ep = this.opts.getEndpoints().find((e) => e.id === parsed.endpointId);
    return ep?.kind ?? null;
  }

  getAgents(): DiscoveredExternalAgent[] {
    const currentIds = new Set(this.opts.getEndpoints().map((e) => e.id));
    const out: DiscoveredExternalAgent[] = [];
    for (const [epId, list] of this.agentsByEndpoint) {
      if (currentIds.has(epId)) out.push(...list);
    }
    return out;
  }

  getAgent(key: string): DiscoveredExternalAgent | undefined {
    const parsed = parseExternalAgentKey(key);
    if (!parsed) return undefined;
    return this.agentsByEndpoint.get(parsed.endpointId)?.find((a) => a.key === key);
  }

  getHealth(): ExternalEndpointHealth[] {
    const now = new Date().toISOString();
    return this.opts.getEndpoints().map((ep) => {
      if (!ep.enabled) {
        return {
          endpointId: ep.id,
          kind: ep.kind,
          status: "disabled" as const,
          agentCount: 0,
          updatedAt: now,
        };
      }
      return (
        this.healthByEndpoint.get(ep.id) ?? {
          endpointId: ep.id,
          kind: ep.kind,
          status: "idle" as const,
          agentCount: this.agentsByEndpoint.get(ep.id)?.length ?? 0,
          updatedAt: now,
        }
      );
    });
  }

  async discoverEndpoint(
    endpointId: string,
    opts?: { userId?: string; signal?: AbortSignal },
  ): Promise<{ agents: DiscoveredExternalAgent[]; health: ExternalEndpointHealth }> {
    const ep = this.opts.getEndpoints().find((e) => e.id === endpointId);
    const now = new Date().toISOString();
    if (!ep) {
      this.agentsByEndpoint.delete(endpointId);
      this.healthByEndpoint.delete(endpointId);
      return {
        agents: [],
        health: {
          endpointId,
          kind: "a2a",
          status: "error",
          agentCount: 0,
          lastError: `Endpoint '${endpointId}' not found`,
          updatedAt: now,
        },
      };
    }
    if (!ep.enabled) {
      this.agentsByEndpoint.delete(endpointId);
      const health: ExternalEndpointHealth = {
        endpointId: ep.id,
        kind: ep.kind,
        status: "disabled",
        agentCount: 0,
        updatedAt: now,
      };
      this.healthByEndpoint.set(ep.id, health);
      return { agents: [], health };
    }

    const timeoutSignal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const discoverySignal = opts?.signal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal;
    const discoverOpts = { userId: opts?.userId, signal: discoverySignal };

    try {
      let discovered: DiscoveredExternalAgent[];
      if (ep.kind === "a2a") {
        discovered = await discoverA2aEndpoint(
          ep,
          { resolveHeaders: this.opts.resolveHeaders, fetchImpl: this.opts.fetchImpl },
          discoverOpts,
        );
      } else if (ep.kind === "agui") {
        discovered = ep.agentIds.map((agentId) => {
          const url = resolveTemplateUrl(ep.urlTemplate ?? "", agentId);
          assertSafeOutboundUrl(url);
          return {
            key: makeExternalAgentKey(ep.id, agentId),
            endpointId: ep.id,
            endpointName: ep.name ?? ep.id,
            id: agentId,
            executorKind: "agui" as const,
            name: agentId,
            ...(ep.description ? { description: ep.description } : {}),
            endpoint: url,
            capabilities: { streaming: true, asyncTasks: false, hitl: false, resume: false },
          };
        });
      } else if (ep.kind === "rest") {
        discovered = await discoverRestEndpoint(
          ep,
          { resolveHeaders: this.opts.resolveHeaders, fetchImpl: this.opts.fetchImpl },
          discoverOpts,
        );
      } else if (ep.kind === "cli") {
        const ids = ep.agentIds.length > 0 ? ep.agentIds : [ep.id];
        const cliPreset = ep.cliPreset ?? "generic";
        discovered = ids.map((agentId) => ({
          key: makeExternalAgentKey(ep.id, agentId),
          endpointId: ep.id,
          endpointName: ep.name ?? ep.id,
          id: agentId,
          executorKind: "cli" as const,
          name: ids.length === 1 && ep.name ? ep.name : agentId,
          ...(ep.description ? { description: ep.description } : {}),
          endpoint: `cli://${ep.command ?? ""}`,
          capabilities: {
            streaming: true,
            asyncTasks: false,
            hitl: false,
            resume: cliPreset !== "generic",
          },
        }));
      } else {
        discovered = [];
      }

      this.agentsByEndpoint.set(ep.id, discovered);
      const health: ExternalEndpointHealth = {
        endpointId: ep.id,
        kind: ep.kind,
        status: "connected",
        agentCount: discovered.length,
        updatedAt: new Date().toISOString(),
      };
      this.healthByEndpoint.set(ep.id, health);
      return { agents: discovered, health };
    } catch (err) {
      this.agentsByEndpoint.delete(ep.id);
      const health: ExternalEndpointHealth = {
        endpointId: ep.id,
        kind: ep.kind,
        status: "error",
        agentCount: 0,
        lastError: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      this.healthByEndpoint.set(ep.id, health);
      return { agents: [], health };
    }
  }

  async discoverAll(opts?: {
    userId?: string;
    signal?: AbortSignal;
  }): Promise<{ agents: DiscoveredExternalAgent[]; health: ExternalEndpointHealth[] }> {
    const endpoints = this.opts.getEndpoints();
    const currentIds = new Set(endpoints.map((e) => e.id));
    for (const id of [...this.agentsByEndpoint.keys()]) {
      if (!currentIds.has(id)) this.agentsByEndpoint.delete(id);
    }
    for (const id of [...this.healthByEndpoint.keys()]) {
      if (!currentIds.has(id)) this.healthByEndpoint.delete(id);
    }
    await Promise.all(endpoints.map((ep) => this.discoverEndpoint(ep.id, opts)));
    return { agents: this.getAgents(), health: this.getHealth() };
  }

  formatCatalogPrompt(): string {
    const agents = this.getAgents();
    if (agents.length === 0) return "";
    const lines = agents.map((a) => {
      const desc = a.description ? ` — ${a.description.slice(0, 160)}` : "";
      return `- \`${a.key}\` (${a.name}, ${a.executorKind.toUpperCase()} via ${a.endpointName})${desc}`;
    });
    return `## Available External Agents\nYou can delegate tasks to these external agents using their \`ext:...\` agentId:\n${lines.join("\n")}`;
  }
}
