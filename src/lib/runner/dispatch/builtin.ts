/**
 * Built-in agent dispatch — server-only.
 *
 * See docs/builtin-runtime.md and docs/orchestrator.md.
 */

import "server-only";

import { inArray } from "drizzle-orm";

import { BuiltInAgent } from "@/lib/copilot/index.server";
import type { ToolDefinition } from "@/lib/copilot/index.server";
import { db } from "@/lib/db";
import { McpServerTable } from "@/lib/db/schema";

import { agentPool } from "@/lib/builtin-agents";
import { resolveLanguageModel } from "@/lib/builtin-agents/model-resolver";
import type { AgentSpec } from "@/lib/builtin-agents/agent-spec";
import { buildBuiltinTools } from "@/lib/builtin-tools";
import { buildDataSourcesPromptBlock } from "@/lib/data-sources/prompt-block.server";
import { buildExtractDatasetTool } from "@/lib/data-sources/runtime-tools";
import { buildGetCurrentDatetimeTool } from "@/lib/time/runtime-tools";
import { buildCalendarPromptBlock } from "@/lib/calendar/prompt-block.server";
import { buildFetchCalendarEventsTool } from "@/lib/calendar/runtime-tools";
import {
  buildChartPromptBlock,
  buildHtmlPagePromptBlock,
  buildBentoSlidesPromptBlock,
} from "@/lib/outcomes/prompt-block.server";
import { mcpProviderPool } from "@/lib/mcp";
import {
  buildMcpToolPrefix,
  namespaceMcpProvider,
  resolveAgentMcpPrefixes,
} from "@/lib/mcp/tool-namespace";
import { buildSshHostsPromptBlock } from "@/lib/ssh/prompt-block.server";
import { buildKbPromptBlock } from "@/lib/kb/prompt-block.server";
import { buildHostFilesPromptBlock } from "@/lib/host-files/prompt-block.server";
import { filterVisibleKbCollectionIds } from "@/lib/kb/access";
import {
  filterVisibleDataSourceIds,
  filterVisibleMcpServerIds,
  filterVisibleSkillIds,
  filterVisibleSshServerIds,
} from "./visibility";
import {
  buildListKbPagesTool,
  buildReadKbPageTool,
} from "@/lib/kb/runtime-tools";
import {
  buildListSshHostsTool,
  buildRunSshCommandTool,
  buildSshPullFileTool,
  buildSshPushFileTool,
} from "@/lib/ssh/runtime-tools";
import { buildRepeatTool } from "@/lib/repeater/runtime-tools";
import type { GracefulMcpProvider } from "@/lib/mcp/client-providers";
import { skillPool, type SkillSpec } from "@/lib/skills";
import {
  buildSkillsRuntime,
  buildRunSkillScriptOnSshTool,
} from "@/lib/skills/runtime-tools";
import { buildRunSkillSqlScriptTool } from "@/lib/skills/db-script-tools";
import type { childLogger } from "@/lib/observability/logger";
import { recordEvent } from "../event-store";
import {
  buildSupervisorRuntime,
  type ParentRunIdHolder,
  type SupervisorRuntime,
} from "../supervisor-tools.server";
import { ERROR_POLICY_BLOCK } from "../tool-failure";
import type { MiddlewareContext } from "@/lib/agent-pipeline/types";
import { composePipelinedMcpProvider, composeToolPipeline } from "@/lib/agent-pipeline/compose";
import { buildServerToolMiddlewares } from "@/lib/agent-pipeline/middlewares";
import {
  resolveOrchestrationMode,
  type OrchestrationModeId,
} from "@/lib/orchestration/modes";
import type { EntityRunMode, EntityRunInitiator } from "../types";
import {
  SAFETY_POLICY_BLOCK,
  AUTO_APPROVAL_POLICY_BLOCK,
  ALWAYS_APPROVAL_POLICY_BLOCK,
} from "@/lib/constants/safety";
import { resolveEffectiveToolApprovalMode } from "@/lib/http/chat-headers";
import type { AgentToolApprovalMode } from "@/lib/builtin-agents/agent-spec";
import { SHARED_STATE_PROMPT_BLOCK } from "@/lib/constants/supervisor";
import { resolveSharedStateEnabled } from "@/lib/types/builtin-agent";

/** Classify a CopilotKit URL: `{agentId, action}` for user-perceived
 *  dispatches; `null` for bookkeeping calls. */
export function classifyBuiltinPath(
  pathname: string,
): { agentId: string; action: "run" | "connect" | "stop" } | null {
  const run = pathname.match(/\/agent\/([^/]+)\/run\b/);
  if (run) return { agentId: run[1], action: "run" };
  const connect = pathname.match(/\/agent\/([^/]+)\/connect\b/);
  if (connect) return { agentId: connect[1], action: "connect" };
  const stop = pathname.match(/\/agent\/([^/]+)\/stop\b/);
  if (stop) return { agentId: stop[1], action: "stop" };
  return null;
}

/** Borrowed MCP provider + serverId for the release ledger. */
export interface BorrowRecord {
  serverId: string;
  provider: GracefulMcpProvider;
}

/**
 * Build-time capability skip. Emitted whenever `buildBuiltinAgents`
 * silently degrades (MCP borrow failure, model resolution, missing
 * spec, supervisor build, …). Persisted as `degraded` rows in
 * `entity_run_event` so admins can see them on the run timeline.
 *
 * Capability axis (mcp / model / spec / supervisor) is implicit in
 * the `reason` prefix.
 */
export interface CapabilityDegradation {
  /** Identifier of the failing thing: mcpServerId / agentId / model. */
  ref: string;
  /** Human-readable name, or null when the thing is already gone. */
  refName: string | null;
  /** Short event tag mirroring the structured log line. */
  reason: string;
  /** Detail — typically `err.message`. */
  message: string;
}

import type { PageContextSnapshot } from "../extract-run-input";

export interface BuiltinAgentsMap {
  agents: Record<string, BuiltInAgent>;
  borrowed: BorrowRecord[];
  /** Per-agent build-time capability skips. */
  degradations: Map<string, CapabilityDegradation[]>;
  /** Per-supervisor parent-run-id holder. Runner sets `current` after
   *  the entity_run row is created so `delegate_to_agent` sub-runs
   *  link back as children. */
  supervisorRunHolders: Map<string, ParentRunIdHolder>;
}

export interface BuiltinBuildContext {
  userId: string;
  isAdmin?: boolean;
  isEditor?: boolean;
  runId?: string;
  /** Active orchestration mode. Only consulted for supervisor agents. */
  mode?: OrchestrationModeId | EntityRunMode;
  /** Transient tool-approval-mode override from chat header.
   *  SECURITY: honored only when `isAdmin || isEditor`; never propagated to delegated sub-runs. */
  approvalModeOverride?: AgentToolApprovalMode;
  initiator?: EntityRunInitiator;
  /** Active editor page context snapshot from the request (if present). */
  pageContext?: PageContextSnapshot | null;
  /** Context for programmatic run start (e.g. expectedDimensionIds for evaluator tools, delegated pageContext). */
  context?: Record<string, unknown>;
  /** Ephemeral read-only file paths granted via chat attachments for this run. */
  sessionReadOnlyFiles?: readonly string[];
}

/**
 * Resolve specs, borrow MCP providers, return `{id → BuiltInAgent}`
 * + borrow ledger. Failures (spec, skill, model, MCP borrow) are
 * dropped silently so one bad agent does not break the listing.
 *
 * Without `ctx`, supervisor tools are skipped (no user context →
 * `delegate_to_agent` would be ambiguous).
 */
export async function buildBuiltinAgents(
  agentIds: string[],
  log: ReturnType<typeof childLogger>,
  ctx?: BuiltinBuildContext,
): Promise<BuiltinAgentsMap> {
  const agents: Record<string, BuiltInAgent> = {};
  const borrowed: BorrowRecord[] = [];
  const degradations: Map<string, CapabilityDegradation[]> = new Map();
  const supervisorRunHolders: Map<string, ParentRunIdHolder> = new Map();

  const recordDegradation = (agentId: string, d: CapabilityDegradation): void => {
    let list = degradations.get(agentId);
    if (!list) {
      list = [];
      degradations.set(agentId, list);
    }
    list.push(d);
  };

  for (const agentId of agentIds) {
    const spec: AgentSpec | null = await agentPool.get(agentId);
    if (!spec) {
      log.warn({ event: "spec_skip", agentId }, "spec unavailable; skipping");
      recordDegradation(agentId, {
        ref: agentId,
        refName: null,
        reason: "spec_skip",
        message: "Agent spec unavailable (disabled, deleted, or invalid).",
      });
      continue;
    }

    // Phase 1 — collect binding ids only; no borrows, no reads yet.
    const mcpServerIds: string[] = [];
    const skillIds: string[] = [];
    const builtinToolNames: Set<string> = new Set();
    const dataSourceIds: string[] = [];
    const sshServerIds: string[] = [];
    const calendarCredentialIds: string[] = [];
    const kbCollectionIds: string[] = [];
    for (const tool of spec.tools) {
      if (tool.kind === "mcp_server") {
        mcpServerIds.push(tool.mcpServerId);
      } else if (tool.kind === "skill") {
        skillIds.push(tool.skillId);
      } else if (tool.kind === "builtin_tool") {
        builtinToolNames.add(tool.name);
      } else if (tool.kind === "datasource") {
        dataSourceIds.push(tool.dataSourceId);
      } else if (tool.kind === "ssh_server") {
        sshServerIds.push(tool.sshServerId);
      } else if (tool.kind === "calendar") {
        calendarCredentialIds.push(tool.calendarCredentialId);
      } else if (tool.kind === "knowledge") {
        kbCollectionIds.push(tool.kbCollectionId);
      }
      // mcp_tool: not yet wired (single-tool granularity).
    }

    // Phase 2 — SECURITY: the binding is the grant, but a grant made against
    // a private resource must not outlive the audience the binder could see —
    // a public agent run by another user would otherwise serve the binder's
    // private skills, SSH hosts, data sources, and MCP servers. Re-filter each
    // bound set against the runner before building anything; no runner
    // identity (programmatic build) fails closed. See docs/skills.md.
    const runnerAuth = ctx
      ? { userId: ctx.userId, isAdmin: ctx.isAdmin, isEditor: ctx.isEditor }
      : undefined;
    const [
      visibleSkillIds,
      visibleSshIds,
      visibleDataSourceIds,
      visibleMcpIds,
      visibleKbIds,
    ] = await Promise.all([
      filterVisibleSkillIds(skillIds, runnerAuth),
      filterVisibleSshServerIds(sshServerIds, runnerAuth),
      filterVisibleDataSourceIds(dataSourceIds, runnerAuth),
      filterVisibleMcpServerIds(mcpServerIds, runnerAuth),
      filterVisibleKbCollectionIds(kbCollectionIds, runnerAuth),
    ]);
    const runnableMcpIds = mcpServerIds.filter((id) => visibleMcpIds.has(id));
    const runnableSkillIds = skillIds.filter((id) => visibleSkillIds.has(id));
    const runnableSshIds = sshServerIds.filter((id) => visibleSshIds.has(id));
    const runnableDataSourceIds = dataSourceIds.filter((id) =>
      visibleDataSourceIds.has(id),
    );
    const runnableKbIds = kbCollectionIds.filter((id) => visibleKbIds.has(id));

    // Phase 3 — borrow MCP providers for the still-visible servers.
    const mcpMetaRows =
      runnableMcpIds.length > 0
        ? await db
            .select({
              id: McpServerTable.id,
              name: McpServerTable.name,
              group: McpServerTable.group,
            })
            .from(McpServerTable)
            .where(inArray(McpServerTable.id, runnableMcpIds))
        : [];
    const mcpPrefixMap = resolveAgentMcpPrefixes(
      mcpMetaRows.map((row) => ({
        serverId: row.id,
        group: row.group,
        name: row.name,
      })),
    );

    const providers: GracefulMcpProvider[] = [];
    for (const mcpServerId of runnableMcpIds) {
      try {
        const provider: GracefulMcpProvider = await mcpProviderPool.borrow(
          mcpServerId,
        );
        borrowed.push({ serverId: mcpServerId, provider });
        const prefix =
          mcpPrefixMap.get(mcpServerId) ??
          buildMcpToolPrefix({ serverId: mcpServerId, name: provider.label });
        providers.push(
          namespaceMcpProvider(provider, { serverId: mcpServerId, prefix }),
        );

        // Borrow can succeed while discovery latched earlier as
        // failed. Inspect health on every borrow so the user-visible
        // degradation surface matches what the agent actually sees.
        // `tools()` awaited so warming-up providers get a chance.
        await provider.tools();
        if (provider.health !== "ready") {
          const reason =
            provider.health === "discovery-timed-out"
              ? "mcp_discovery_timed_out"
              : "mcp_discovery_failed";
          const message =
            provider.lastErrorMessage ?? `MCP provider state: ${provider.health}`;
          log.warn(
            {
              event: reason,
              agentId,
              mcpServerId,
              providerHealth: provider.health,
              message,
            },
            "MCP discovery did not succeed; agent will run without these tools",
          );
          recordDegradation(agentId, {
            ref: mcpServerId,
            refName: provider.label,
            reason,
            message,
          });

          // Evict with cooldown so subsequent dispatches don't keep
          // using a known-bad provider AND don't pummel the upstream
          // with reconnects every turn. Fire-and-forget.
          void mcpProviderPool.evictWithCooldown(mcpServerId).catch((e) => {
            log.warn(
              {
                event: "mcp_evict_failed",
                mcpServerId,
                err: e instanceof Error ? { name: e.name, message: e.message } : String(e),
              },
              "evictWithCooldown failed; pool state may be inconsistent",
            );
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(
          {
            event: "mcp_borrow_failed",
            agentId,
            mcpServerId,
            err:
              err instanceof Error
                ? { message: err.message, name: err.name }
                : String(err),
          },
          "mcp borrow failed; agent will run without it",
        );
        recordDegradation(agentId, {
          ref: mcpServerId,
          refName: null,
          reason: "mcp_borrow_failed",
          message,
        });
      }
    }

    const skillSpecs: SkillSpec[] = await skillPool.getMany(runnableSkillIds);
    const hasSshScripts = skillSpecs.some((s) => s.scriptsOnSsh.size > 0);
    const hasSshBindings = runnableSshIds.length > 0;
    const hasDbScripts = skillSpecs.some((s) => s.scriptsOnDb.size > 0);
    const hasDbBindings = runnableDataSourceIds.length > 0;
    const skillsRuntime = buildSkillsRuntime({
      specs: skillSpecs,
      hasSshBindings,
      hasDbBindings,
    });
    const dataSourcesRuntime =
      await buildDataSourcesPromptBlock(runnableDataSourceIds);
    const sshHostsRuntime =
      await buildSshHostsPromptBlock(runnableSshIds);
    const kbRuntime = await buildKbPromptBlock(runnableKbIds);

    // Binding any data source auto-mounts `extract_dataset_by_sql`.
    // Built directly (not through buildBuiltinTools) — the user-tickable
    // catalog deliberately omits it; routing through there would drop
    // the slug on lookup miss.
    const dataSourceTools: ToolDefinition[] = runnableDataSourceIds.length > 0
      ? [buildExtractDatasetTool(runnableDataSourceIds)]
      : [];

    // Binding any ssh_server auto-mounts run_ssh_command + list_ssh_hosts.
    // SFTP tools (ssh_push_file + ssh_pull_file) are mounted when at least one
    // bound enabled ssh_server has `sftpEnabled: true`.
    const sshTools: ToolDefinition[] = runnableSshIds.length > 0
      ? [
          buildRunSshCommandTool({ agentSshServerIds: runnableSshIds }),
          buildListSshHostsTool({ agentSshServerIds: runnableSshIds }),
          ...(sshHostsRuntime.hasSftpEnabled
            ? [
                buildSshPushFileTool({ agentSshServerIds: runnableSshIds }),
                buildSshPullFileTool({ agentSshServerIds: runnableSshIds }),
              ]
            : []),
        ]
      : [];

    // Binding any kb_collection auto-mounts list_kb_pages + read_kb_page. The
    // pair is a capability rather than a checkbox, so it is absent from the
    // user-tickable catalog and built directly here.
    const kbTools: ToolDefinition[] = runnableKbIds.length > 0
      ? [
          buildListKbPagesTool({ agentKbCollectionIds: runnableKbIds }),
          buildReadKbPageTool({ agentKbCollectionIds: runnableKbIds }),
        ]
      : [];

    // Mounting run_skill_script_on_ssh requires BOTH at least one bound skill
    // declaring scripts-on-ssh AND at least one bound ssh_server. The same
    // condition is fed back into buildSkillsRuntime so its routing errors and
    // prompt notes never point at a tool that is not mounted.
    const skillSshTools: ToolDefinition[] =
      hasSshScripts && hasSshBindings
        ? [
            buildRunSkillScriptOnSshTool({
              specs: skillSpecs,
              agentSshServerIds: runnableSshIds,
            }),
          ]
        : [];

    // Mounting run_skill_sql_script requires BOTH a skill declaring
    // scripts-on-db AND a bound data source. The same condition is fed into
    // buildSkillsRuntime so its prompt never advertises an absent tool.
    const skillDbTools: ToolDefinition[] =
      hasDbScripts && hasDbBindings
        ? [
            buildRunSkillSqlScriptTool({
              specs: skillSpecs,
              agentDataSourceIds: runnableDataSourceIds,
            }),
          ]
        : [];

    // Binding any calendar credential auto-mounts fetch_calendar_events.
    const calendarRuntime =
      await buildCalendarPromptBlock(calendarCredentialIds);
    const calendarTools: ToolDefinition[] = calendarCredentialIds.length > 0
      ? [buildFetchCalendarEventsTool({ agentCalendarCredentialIds: calendarCredentialIds })]
      : [];

    // Ambient tools — mounted on EVERY non-supervisor built-in agent
    // regardless of bindings or user toggles.
    //
    //   • `get_current_datetime` — read "now" in the user's timezone.
    //     `userId` is captured in the closure; absent on some
    //     programmatic builds → server-tz fallback.
    const ambientTools: ToolDefinition[] = [
      buildGetCurrentDatetimeTool({ userId: ctx?.userId }),
    ];

    const supervisorTools: SupervisorRuntime["tools"] = [];
    let supervisorCatalogBlock = "";
    const isSupervisor: boolean = spec.role === "supervisor";
    if (isSupervisor && ctx) {
      const holder: ParentRunIdHolder = {
        current: undefined,
        threadId: undefined,
      };
      supervisorRunHolders.set(agentId, holder);
      try {
        const rt = await buildSupervisorRuntime({
          userId: ctx.userId,
          supervisorAgentId: agentId,
          parentRunIdHolder: holder,
          pageContext: ctx.pageContext,
        });
        supervisorTools.push(...rt.tools);
        supervisorCatalogBlock = rt.catalogPromptBlock;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(
          { event: "supervisor_build_failed", agentId, err: message },
          "supervisor runtime build failed; agent will run without delegation tools",
        );
        recordDegradation(agentId, {
          ref: agentId,
          refName: spec.name,
          reason: "supervisor_build_failed",
          message,
        });
      }
    } else if (isSupervisor && !ctx) {
      log.debug(
        { event: "supervisor_tools_skipped", agentId },
        "supervisor tools skipped: no user context (programmatic build)",
      );
    }
    
    const isEvaluator: boolean =
      spec.role === "evaluator" && ctx?.initiator === "evaluator";
    const evaluatorTools: ToolDefinition[] = [];
    if (isEvaluator) {
      const { buildSubmitEvaluationScoresTool } = await import(
        "@/lib/evaluation/runtime-tools"
      );
      evaluatorTools.push(
        buildSubmitEvaluationScoresTool(),
      );
    }

    const isTester: boolean = spec.role === "tester";
    const testerTools: ToolDefinition[] = [];
    if (isTester && ctx?.userId) {
      const { buildTesterTools } = await import("@/lib/testing/tester-tools.server");
      testerTools.push(
        ...buildTesterTools({
          userId: ctx.userId,
          isAdmin: ctx.isAdmin,
          isEditor: ctx.isEditor,
        }),
      );
    }

    const isSharedStateEnabled: boolean = resolveSharedStateEnabled({
      sharedStateEnabled: spec.sharedStateEnabled,
      role: spec.role,
    });
    const sharedStateTools: ToolDefinition[] = [];
    if (isSharedStateEnabled && ctx?.userId) {
      const { buildTraceDetailsTool } = await import("@/lib/trace/trace-details-tool");
      sharedStateTools.push(
        buildTraceDetailsTool({
          userId: ctx.userId,
          isAdmin: ctx.isAdmin,
        }),
      );
    }

    // User-selected built-in tools. Unknown names are dropped — a
    // junction row pointing at a retired tool name must not crash.
    // Binding-implied tools are built directly above, not here.
    // `repeat_tool` is context-dependent (binds to active toolkit) and built below.
    const hasRepeatTool = builtinToolNames.has("repeat_tool");
    const otherBuiltinToolNames = [...builtinToolNames].filter((n) => n !== "repeat_tool");
    const builtinTools: ToolDefinition[] = ctx?.sessionReadOnlyFiles?.length
      ? buildBuiltinTools(otherBuiltinToolNames, {
          sessionReadOnlyFiles: ctx.sessionReadOnlyFiles,
        })
      : buildBuiltinTools(otherBuiltinToolNames);

    // Chart prompt block — usage policy for the opt-in
    // `generate_echarts_config` server tool. Skipped for supervisor
    // or if the tool is not explicitly enabled for this agent.
    // See docs/data-visualization.md.
    const hasEcharts = builtinToolNames.has("generate_echarts_config");
    const chartPromptBlock: string = (isSupervisor || !hasEcharts)
      ? ""
      : buildChartPromptBlock({
          hasDataSource: runnableDataSourceIds.length > 0,
          hasSandbox: builtinToolNames.has("run_code_in_sandbox"),
        });

    // HTML page prompt block — usage policy for `generate_html_page`.
    // Unlike chart, HTML is available to supervisor (default-enabled
    // on Nango for reports/dashboards).
    const hasHtmlPage = builtinToolNames.has("generate_html_page");
    const htmlPagePromptBlock: string = !hasHtmlPage
      ? ""
      : buildHtmlPagePromptBlock();

    // Bento slides prompt block — usage policy for `generate_bento_slides`.
    const hasBentoSlides = builtinToolNames.has("generate_bento_slides");
    const bentoSlidesPromptBlock: string = !hasBentoSlides
      ? ""
      : buildBentoSlidesPromptBlock();

    const hasHostFileTools =
      builtinToolNames.has("read_file")
      || builtinToolNames.has("write_file")
      || builtinToolNames.has("download_file");
    const hostFilesPromptBlock: string = !hasHostFileTools
      ? ""
      : buildHostFilesPromptBlock();

    const generativeUiPriorityBlock: string =
      spec.generativeUiEnabled && (hasEcharts || hasHtmlPage)
        ? [
            "## UI & Visualization Tool Priority",
            "1. **When the `render_ui` tool is available, prefer it first** for structured layouts, cards, tables, tabs, reports, and standard charts.",
            ...(hasEcharts
              ? ["2. **Use `generate_echarts_config`** when `render_ui` is unavailable or cannot express the chart (e.g. external dataset separation, multi-axis, custom tooltips, or specialized ECharts series)."]
              : []),
            ...(hasHtmlPage
              ? [`${hasEcharts ? "3" : "2"}. **Use \`generate_html_page\`** when \`render_ui\` is unavailable or cannot build the requested experience (e.g. free-form HTML/CSS/JS pages or interactive games).`]
              : []),
          ].join("\n")
        : "";

    // Always true in practice — `ambientTools` is never empty. Kept as
    // a disjunction so the invariant still holds if ambient tools ever
    // become conditional. `maxSteps` below depends on this: a tool-only
    // turn (e.g. get_current_datetime) needs a step left to reply.
    const hasTools: boolean =
      providers.length > 0
      || skillsRuntime.tools.length > 0
      || supervisorTools.length > 0
      || evaluatorTools.length > 0
      || testerTools.length > 0
      || sharedStateTools.length > 0
      || builtinTools.length > 0
      || hasRepeatTool
      || dataSourceTools.length > 0
      || sshTools.length > 0
      || calendarTools.length > 0
      || ambientTools.length > 0;

    const effectiveApprovalMode: AgentToolApprovalMode =
      resolveEffectiveToolApprovalMode({
        configured: spec.toolApprovalMode,
        override: ctx?.approvalModeOverride,
        canOverride: Boolean(ctx?.isAdmin || ctx?.isEditor),
      });

    // Prompt composition order — see docs/prompts.md.
    const modeSuffix: string =
      isSupervisor && ctx?.mode
        ? resolveOrchestrationMode(ctx.mode).promptDirective
        : "";
    const composedPrompt: string | undefined = (() => {
      const parts: string[] = [];

      if (isSupervisor) {
        if (spec.prompt && spec.prompt.trim().length > 0) {
          parts.push(spec.prompt.trim());
        }
      } else {
        parts.push(SAFETY_POLICY_BLOCK);
        if (spec.prompt && spec.prompt.trim().length > 0) {
          parts.push(spec.prompt.trim());
        }
      }

      if (skillsRuntime.promptBlock.length > 0) {
        parts.push(skillsRuntime.promptBlock);
      }
      if (dataSourcesRuntime.promptBlock.length > 0) {
        parts.push(dataSourcesRuntime.promptBlock);
      }
      if (sshHostsRuntime.promptBlock.length > 0) {
        parts.push(sshHostsRuntime.promptBlock);
      }
      if (calendarRuntime.promptBlock.length > 0) {
        parts.push(calendarRuntime.promptBlock);
      }
      if (kbRuntime.promptBlock.length > 0) parts.push(kbRuntime.promptBlock);
      if (hostFilesPromptBlock.length > 0) parts.push(hostFilesPromptBlock);
      if (chartPromptBlock.length > 0) parts.push(chartPromptBlock);
      if (htmlPagePromptBlock.length > 0) parts.push(htmlPagePromptBlock);
      if (bentoSlidesPromptBlock.length > 0) parts.push(bentoSlidesPromptBlock);
      if (generativeUiPriorityBlock.length > 0) parts.push(generativeUiPriorityBlock);

      if (resolveSharedStateEnabled({ sharedStateEnabled: spec.sharedStateEnabled, role: spec.role })) {
        parts.push(SHARED_STATE_PROMPT_BLOCK);
      }

      if (typeof ctx?.context?.pageContext === "string" && ctx.context.pageContext.trim().length > 0) {
        parts.push(`## Active Page Context Snapshot (Read-Only Reference)\n\n${ctx.context.pageContext.trim()}`);
      }

      if (isSupervisor) {
        if (supervisorCatalogBlock.length > 0) {
          parts.push(supervisorCatalogBlock);
        }
        if (modeSuffix.length > 0) parts.push(modeSuffix);
      } else if (hasTools) {
        parts.push(ERROR_POLICY_BLOCK);
      }

      if (effectiveApprovalMode === "auto") {
        parts.push(AUTO_APPROVAL_POLICY_BLOCK);
      } else if (effectiveApprovalMode === "always") {
        parts.push(ALWAYS_APPROVAL_POLICY_BLOCK);
      }

      return parts.length === 0 ? undefined : parts.join("\n\n");
    })();

    let resolvedModel: ReturnType<typeof resolveLanguageModel>;
    try {
      resolvedModel = resolveLanguageModel(spec);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(
        {
          event: "model_resolve_failed",
          agentId,
          modelProvider: spec.modelProvider,
          model: spec.model,
          err: err instanceof Error ? { message: err.message, name: err.name } : String(err),
        },
        "model resolution failed; skipping agent",
      );
      recordDegradation(agentId, {
        ref: `${spec.modelProvider}/${spec.model}`,
        refName: null,
        reason: "model_resolve_failed",
        message,
      });
      continue;
    }

    /** Tools that must never be gated by the approval interceptor. */
    const APPROVAL_EXEMPT_TOOLS = new Set([
      // Supervisor orchestration — blocking these would deadlock sub-runs
      "delegate_to_agent",
      "delegate_async",
      "get_agent_details",
      "list_schedules",
      // Evaluator system tool
      "submit_evaluation_scores",
      // Tester execution, discovery & forensic tools
      "list_test_suites",
      "get_test_suite_details",
      "get_test_case_details",
      "get_test_results",
      "run_test_case",
      "run_test_suite",
      "get_mcp_tool_schema",
      "get_agent_spec",
      "get_assertion_schema",
      // Ambient read-only
      "get_current_datetime",
      "list_ssh_hosts",
      "list_kb_pages",
      "read_kb_page",
      "get_trace_details",
      // Skill metadata tools (read-only; `run_skill_script` is risk-classified as `low` in Risk Guard)
      "get_skill",
      "list_skill_files",
      "get_skill_file",
      // Repeater coordinator tool
      "repeat_tool",
    ]);

    // Wrap server tools so an uncaught throw becomes
    // `{ isError: true, ... }` instead of an AI SDK `tool-error`
    // that CopilotKit 1.56 drops. MCP tools are already wrapped at
    // borrow time, so providers[] is left untouched.
    // Agent-pipeline (P0): ordered middleware chain applies to BOTH
    // server-side tools and MCP providers identically.
    const pipelineMiddlewares = buildServerToolMiddlewares({
      approvalMode: effectiveApprovalMode,
      exemptTools: APPROVAL_EXEMPT_TOOLS,
      log,
    });
    // G20 Headless Deny: Infer headless mode from context
    // Headless runs include async mode, scheduled runs, and evaluator-initiated runs
    const isHeadless =
      ctx?.mode === "async" ||
      ctx?.initiator === "schedule" ||
      ctx?.initiator === "evaluator";

    const pipelineCtx: MiddlewareContext = {
      runId: ctx?.runId,
      userId: ctx?.userId ?? "",
      agentId,
      isHeadless,
      metadata: {
        agentSshServerIds: runnableSshIds,
        agentDataSourceIds: runnableDataSourceIds,
      },
    };
    const toolPipeline = composeToolPipeline(pipelineMiddlewares, pipelineCtx);

    const pipelinedProviders = providers.map((p) =>
      composePipelinedMcpProvider(p, pipelineMiddlewares, pipelineCtx),
    );

    let repeatTool: ToolDefinition | undefined;
    if (hasRepeatTool) {
      repeatTool = buildRepeatTool({
        getTool: async (name: string) => {
          for (const provider of pipelinedProviders) {
            const tools = (await provider.tools()) as Record<
              string,
              { execute?: (args: unknown) => Promise<unknown> }
            >;
            if (tools && name in tools && typeof tools[name].execute === "function") {
              return tools[name];
            }
          }
          return serverTools.find((t) => t.name === name);
        },
        availableToolNames: async () => {
          const names: string[] = [];
          for (const provider of pipelinedProviders) {
            const tools = (await provider.tools()) as Record<string, unknown>;
            if (tools) names.push(...Object.keys(tools));
          }
          names.push(...serverTools.map((t) => t.name).filter((n) => n !== "repeat_tool"));
          return Array.from(new Set(names));
        },
      });
    }

    const serverTools: ToolDefinition[] = [
      ...skillsRuntime.tools,
      ...skillSshTools,
      ...skillDbTools,
      ...supervisorTools,
      ...evaluatorTools,
      ...testerTools,
      ...sharedStateTools,
      ...builtinTools,
      ...(repeatTool ? [repeatTool] : []),
      ...dataSourceTools,
      ...sshTools,
      ...kbTools,
      ...calendarTools,
      ...ambientTools,
    ].map((t) => toolPipeline(t));

    agents[agentId] = new BuiltInAgent({
      model: resolvedModel.model,
      // apiKey only when model is a string — custom AI SDK instances
      // carry their own auth.
      ...(resolvedModel.apiKey !== undefined ? { apiKey: resolvedModel.apiKey } : {}),
      ...(composedPrompt !== undefined ? { prompt: composedPrompt } : {}),
      ...(spec.temperature !== null ? { temperature: spec.temperature } : {}),
      toolChoice: "auto",
      maxSteps: hasTools ? spec.maxSteps : 1,
      // SECURITY: disable CopilotKit's server-side URL downloader so
      // BuiltInAgent never fetches arbitrary attachment URLs from the network;
      // Nango enforces its own session-file / download_file SSRF boundaries.
      urlDownload: "disabled",
      // mcpClients (user-managed lifecycle) — pool owns connections.
      // Pipeline wraps MCP tools identically to serverTools.
      ...(pipelinedProviders.length > 0
        ? {
            mcpClients: pipelinedProviders,
          }
        : {}),
      ...(serverTools.length > 0 ? { tools: serverTools } : {}),
    });
  }

  return { agents, borrowed, degradations, supervisorRunHolders };
}

/**
 * Persist build-time capability degradations as `degraded` rows
 * starting at `startSeq`. Returns `startSeq + list.length` so the
 * agent's stream picks up at the next seq without PK collision.
 * Best-effort: per-row failures are logged and swallowed.
 *
 * The caller writes user_message at seq 0 first, then calls this
 * with `startSeq = 1` so the timeline reads
 * `user_message → degraded → started → …`.
 */
export async function recordCapabilityDegradations(
  runId: string,
  list: CapabilityDegradation[],
  log: ReturnType<typeof childLogger>,
  startSeq: number,
): Promise<number> {
  if (list.length === 0) return startSeq;
  for (let i = 0; i < list.length; i += 1) {
    const seq = startSeq + i;
    try {
      await recordEvent(runId, seq, "degraded", list[i]);
    } catch (err) {
      log.warn(
        {
          event: "degraded_write_failed",
          runId,
          seq,
          err: err instanceof Error ? { message: err.message, name: err.name } : String(err),
        },
        "failed to persist degraded event; continuing",
      );
    }
  }
  return startSeq + list.length;
}

/** CONTRACT: release each borrow exactly once. */
export function releaseBuiltinBorrows(borrowed: BorrowRecord[]): void {
  for (const b of borrowed) {
    mcpProviderPool.release(b.serverId, b.provider);
  }
}
