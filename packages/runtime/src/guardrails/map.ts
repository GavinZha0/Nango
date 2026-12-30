// Runtime security map aggregator: combines SECURITY_CHECKPOINTS with live runtime state & 24h hits.
import type { NangoKernel } from "@nango/kernel";
import {
  SECURITY_CHECKPOINTS,
  type SecurityCheckpointId,
  type SecurityNodeSpec,
} from "@nango/shared";
import type { ConfigStore } from "../config/store.js";
import type { WorkspaceManager } from "../workspace/watcher.js";

export interface SecurityMapNodeState extends SecurityNodeSpec {
  enabled: boolean;
  status: "implemented" | "planned";
  summary: string;
  guards: string[];
  hits24h: number;
}

export interface SecurityMapResponse {
  nodes: SecurityMapNodeState[];
  totals: {
    total: number;
    alwaysOn: number;
    configurable: number;
    platform: number;
    planned: number;
    hits24h: number;
  };
}

export interface DescribeSecurityMapOptions {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  config?: ConfigStore;
  userId?: string;
}

export function describeSecurityMap(opts: DescribeSecurityMapOptions): SecurityMapResponse {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const hitCounts = opts.kernel.store.history.countSecurityEventsByNodeSince(since24h, opts.userId);
  const guardsByNode = new Map<SecurityCheckpointId, string[]>();
  for (const guard of opts.kernel.security.listGuards()) {
    const list = guardsByNode.get(guard.checkpoint) ?? [];
    list.push(guard.id);
    guardsByNode.set(guard.checkpoint, list);
  }

  const snapshot = opts.workspace.getSnapshot();
  const policyRulesCount = snapshot.policies.rules.length;
  const blockedPathsCount = snapshot.policies.blockedPaths.length;
  const sensitiveCfg = snapshot.policies.guardrails.sensitive;
  const enabledInputRules = sensitiveCfg.rules.filter(
    (r) => r.enabled && r.scopes.includes("input"),
  ).length;
  const enabledToolRules = sensitiveCfg.rules.filter(
    (r) => r.enabled && r.scopes.includes("tool_result"),
  ).length;
  const enabledOutputRules = sensitiveCfg.rules.filter(
    (r) => r.enabled && r.scopes.includes("output"),
  ).length;
  const failedGuardrailRules = snapshot.errors.filter((e) =>
    e.message.startsWith("[guardrail-rule]"),
  ).length;
  const failedSuffix =
    failedGuardrailRules > 0
      ? ` · ${failedGuardrailRules} ${failedGuardrailRules === 1 ? "rule" : "rules"} failed to load`
      : "";
  const authorizedPathsCount = opts.config?.getAuthorizedPaths().length ?? 0;
  const hostShellEnabled = opts.config?.get("host.shell.enabled") ?? false;
  const sandboxMode = opts.config?.get("sandbox.mode") ?? "wasm";

  const nodes: SecurityMapNodeState[] = SECURITY_CHECKPOINTS.map((spec) => {
    const guards = guardsByNode.get(spec.id) ?? [];
    const hits24h = hitCounts[spec.id] ?? 0;
    const status = spec.planned ? "planned" : "implemented";

    let enabled = !spec.planned;
    let summary = spec.planned ? "Planned" : "Always on";

    switch (spec.id) {
      case "ingress.identity":
        summary = "Platform";
        break;
      case "ingress.sensitive":
        enabled = sensitiveCfg.secretDetection.enabled || enabledInputRules > 0;
        summary =
          (sensitiveCfg.secretDetection.enabled
            ? `Secret detection (${sensitiveCfg.secretDetection.action})${enabledInputRules > 0 ? ` · ${enabledInputRules} ${enabledInputRules === 1 ? "rule" : "rules"}` : ""}`
            : enabledInputRules > 0
              ? `${enabledInputRules} input ${enabledInputRules === 1 ? "rule" : "rules"} on`
              : "Off") + failedSuffix;
        break;
      case "pretool.approval":
        summary =
          policyRulesCount > 0
            ? `Always on · ${policyRulesCount} policy ${policyRulesCount === 1 ? "rule" : "rules"}`
            : "Always on";
        break;
      case "pretool.path":
        summary = `${authorizedPathsCount} authorized ${authorizedPathsCount === 1 ? "path" : "paths"}${blockedPathsCount > 0 ? ` · ${blockedPathsCount} custom blocked` : ""}`;
        break;
      case "pretool.resource":
        summary =
          guards.length > 0
            ? `Always on · ${guards.length} domain ${guards.length === 1 ? "guard" : "guards"}`
            : "Always on";
        break;
      case "pretool.network":
        summary = "Always on · SSRF & redirect guard";
        break;
      case "exec.host-shell":
        enabled = hostShellEnabled;
        summary = hostShellEnabled ? "Enabled (run_cmd active)" : "Disabled (default)";
        break;
      case "exec.sandbox":
        summary = sandboxMode === "opensandbox" ? "OpenSandbox container" : "Pyodide WASM";
        break;
      case "result.untrusted":
        summary = "Always on · Inbox fence & tag strip";
        break;
      case "result.sensitive":
        summary = `Credentials always masked${enabledToolRules > 0 ? ` · ${enabledToolRules} ${enabledToolRules === 1 ? "rule" : "rules"} on` : ""}${failedSuffix}`;
        break;
      case "egress.sensitive":
        summary = `Credentials always masked${enabledOutputRules > 0 ? ` · ${enabledOutputRules} ${enabledOutputRules === 1 ? "rule" : "rules"} on` : ""}${failedSuffix}`;
        break;
      default:
        break;
    }

    return {
      ...spec,
      enabled,
      status,
      summary,
      guards,
      hits24h,
    };
  });

  let alwaysOn = 0;
  let configurable = 0;
  let platform = 0;
  let planned = 0;
  let totalHits24h = 0;

  for (const n of nodes) {
    if (n.kind === "I") alwaysOn++;
    else if (n.kind === "C" || n.kind === "C*") configurable++;
    else if (n.kind === "P") platform++;
    if (n.planned) planned++;
    totalHits24h += n.hits24h;
  }

  return {
    nodes,
    totals: {
      total: nodes.length,
      alwaysOn,
      configurable,
      platform,
      planned,
      hits24h: totalHits24h,
    },
  };
}
