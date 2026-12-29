// A2A v1.0+ two-stage AgentCard discovery (public well-known card + optional extended card).
import { assertSafeOutboundUrl, assertSafeResponseUrl, createSafeFetch } from "@nango/kernel";
import {
  makeExternalAgentKey,
  type DiscoveredExternalAgent,
  type DiscoveredExternalAgentSkill,
  type ExternalEndpointConfig,
} from "@nango/shared";
import { resolveTemplateUrl, stripTrailingSlash } from "../shared/url.js";

export interface A2aDiscoveryDeps {
  fetchImpl?: typeof fetch;
  resolveHeaders: (
    credentialRef: string | undefined,
    userId?: string,
  ) => Promise<Record<string, string>>;
}

interface RawAgentCard {
  name?: string;
  description?: string;
  version?: string;
  url?: string;
  protocolVersion?: string;
  documentationUrl?: string;
  capabilities?: {
    streaming?: boolean;
    pushNotifications?: boolean;
    extendedAgentCard?: boolean;
    stateTransitionHistory?: boolean;
  };
  supportedInterfaces?: Array<{
    url?: string;
    protocolBinding?: string;
    protocolVersion?: string;
  }>;
  skills?: Array<{
    id?: string;
    name?: string;
    description?: string;
    tags?: string[];
    examples?: string[];
  }>;
}

function resolveCardInterface(
  card: RawAgentCard,
  fallbackUrl: string,
): { endpoint: string; protocolVersion?: string } {
  if (Array.isArray(card.supportedInterfaces)) {
    const httpIface = card.supportedInterfaces.find(
      (i) =>
        typeof i.url === "string" &&
        i.url.trim().length > 0 &&
        (!i.protocolBinding || !i.protocolBinding.toLowerCase().includes("grpc")),
    );
    if (httpIface?.url) {
      return {
        endpoint: stripTrailingSlash(httpIface.url),
        protocolVersion: httpIface.protocolVersion?.trim() || card.protocolVersion?.trim(),
      };
    }
  }
  const endpoint =
    typeof card.url === "string" && card.url.trim().length > 0
      ? stripTrailingSlash(card.url)
      : fallbackUrl;
  return { endpoint, protocolVersion: card.protocolVersion?.trim() };
}

function normalizeSkills(raw: RawAgentCard["skills"]): DiscoveredExternalAgentSkill[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw
    .filter((s) => s && (s.id || s.name))
    .map((s, idx) => ({
      id: s.id ?? `skill-${idx}`,
      name: s.name ?? s.id ?? `Skill ${idx + 1}`,
      ...(s.description ? { description: s.description } : {}),
      ...(Array.isArray(s.tags) && s.tags.length ? { tags: s.tags } : {}),
      ...(Array.isArray(s.examples) && s.examples.length ? { examples: s.examples } : {}),
    }));
}

async function fetchPublicCard(
  baseUrl: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RawAgentCard> {
  const cardUrl = `${stripTrailingSlash(baseUrl)}/.well-known/agent-card.json`;
  const res = await fetchImpl(cardUrl, {
    method: "GET",
    headers: { Accept: "application/json", ...headers },
    signal,
  });
  assertSafeResponseUrl(res);
  if (!res.ok) {
    throw new Error(`AgentCard fetch failed (${res.status}) at ${cardUrl}`);
  }
  return (await res.json()) as RawAgentCard;
}

async function tryFetchExtendedCard(
  endpointUrl: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RawAgentCard | null> {
  try {
    const res = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `ext-card-${Date.now()}`,
        method: "agent/getAuthenticatedExtendedCard",
        params: {},
      }),
      signal,
    });
    assertSafeResponseUrl(res);
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: RawAgentCard; error?: unknown };
    return json.result && typeof json.result === "object" ? json.result : null;
  } catch {
    return null;
  }
}

export async function discoverA2aEndpoint(
  config: ExternalEndpointConfig,
  deps: A2aDiscoveryDeps,
  opts?: { userId?: string; signal?: AbortSignal },
): Promise<DiscoveredExternalAgent[]> {
  if (!config.urlTemplate) {
    throw new Error(`A2A endpoint '${config.id}' is missing urlTemplate`);
  }
  const fetchImpl = createSafeFetch(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : undefined);
  const authHeaders = await deps.resolveHeaders(config.credentialRef, opts?.userId);
  const hasAuth = Object.keys(authHeaders).length > 0;
  const results: DiscoveredExternalAgent[] = [];
  const errors: string[] = [];

  for (const agentId of config.agentIds) {
    try {
      const baseUrl = resolveTemplateUrl(config.urlTemplate, agentId);
      assertSafeOutboundUrl(baseUrl);

      let card = await fetchPublicCard(baseUrl, authHeaders, fetchImpl, opts?.signal);
      let resolved = resolveCardInterface(card, baseUrl);
      assertSafeOutboundUrl(resolved.endpoint);

      if (card.capabilities?.extendedAgentCard && hasAuth) {
        const ext = await tryFetchExtendedCard(
          resolved.endpoint,
          authHeaders,
          fetchImpl,
          opts?.signal,
        );
        if (ext) {
          card = ext;
          resolved = resolveCardInterface(card, resolved.endpoint);
          assertSafeOutboundUrl(resolved.endpoint);
        }
      }

      results.push({
        key: makeExternalAgentKey(config.id, agentId),
        endpointId: config.id,
        endpointName: config.name ?? config.id,
        id: agentId,
        executorKind: "a2a",
        name: card.name?.trim() || agentId,
        ...(card.description ? { description: card.description } : {}),
        ...(card.version ? { version: card.version } : {}),
        discoveryUrl: `${stripTrailingSlash(baseUrl)}/.well-known/agent-card.json`,
        endpoint: resolved.endpoint,
        capabilities: {
          streaming: card.capabilities?.streaming !== false,
          asyncTasks: true,
          hitl: true,
          resume: true,
          pushNotifications: Boolean(card.capabilities?.pushNotifications),
          extendedAgentCard: Boolean(card.capabilities?.extendedAgentCard),
        },
        skills: normalizeSkills(card.skills),
        ...(resolved.protocolVersion ? { protocolVersion: resolved.protocolVersion } : {}),
        ...(card.documentationUrl ? { documentationUrl: card.documentationUrl } : {}),
        raw: card,
      });
    } catch (err) {
      errors.push(`${agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (results.length === 0 && errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  return results;
}
