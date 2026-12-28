// Server-side target and strategy resolution for chat, schedule, and delegated submissions (O-1a).
import {
  NangoError,
  type ApprovalMode,
  type ApprovalModeSource,
  type TaskStrategy,
  type WorkspaceSnapshot,
} from "@nango/shared";

export interface ExternalAgentRef {
  id: string;
  executorKind?: string;
}

export interface ResolveTargetInput {
  workspace: WorkspaceSnapshot;
  externalAgents?: readonly ExternalAgentRef[];
  targetType?: "agent" | "team" | "workflow" | "test_suite";
  targetId: string;
  requestedStrategy?: TaskStrategy;
  registeredStrategies?: ReadonlySet<string>;
}

export interface ResolvedSubmissionTarget {
  agentId: string;
  executorKind: string;
  strategy: TaskStrategy;
  approvalMode: ApprovalMode | null;
  approvalModeSource: ApprovalModeSource | null;
  teamId?: string;
}

const BUILTIN_STRATEGIES: ReadonlySet<string> = new Set(["react", "plan_execute", "supervisor"]);

export function resolveSubmissionTarget(input: ResolveTargetInput): ResolvedSubmissionTarget {
  const targetType = input.targetType ?? "agent";
  const allowedBuiltin = input.registeredStrategies ?? BUILTIN_STRATEGIES;

  if (targetType === "workflow" || targetType === "test_suite") {
    throw new NangoError(
      "INVALID_STATE",
      `Unsupported target type '${targetType}' for '${input.targetId}'`,
    );
  }

  if (targetType === "team") {
    const team = input.workspace.teams.get(input.targetId);
    if (!team) {
      throw new NangoError("NOT_FOUND", `Team not found: '${input.targetId}'`);
    }
    const lead = input.workspace.agents.get(team.leadAgentId);
    if (!lead) {
      throw new NangoError(
        "NOT_FOUND",
        `Lead agent '${team.leadAgentId}' not found for team '${team.id}'`,
      );
    }
    const strategy: TaskStrategy = input.requestedStrategy ?? team.mode;
    if (!allowedBuiltin.has(strategy)) {
      throw new NangoError("INVALID_STATE", `Unknown orchestration strategy: '${strategy}'`);
    }
    return {
      agentId: lead.id,
      executorKind: "builtin",
      strategy,
      approvalMode: lead.approvalMode ?? null,
      approvalModeSource: lead.approvalMode ? "agent" : null,
      teamId: team.id,
    };
  }

  const agent = input.workspace.agents.get(input.targetId);
  if (agent) {
    const strategy: TaskStrategy = input.requestedStrategy ?? agent.strategy;
    if (!allowedBuiltin.has(strategy)) {
      throw new NangoError("INVALID_STATE", `Unknown orchestration strategy: '${strategy}'`);
    }
    return {
      agentId: agent.id,
      executorKind: "builtin",
      strategy,
      approvalMode: agent.approvalMode ?? null,
      approvalModeSource: agent.approvalMode ? "agent" : null,
    };
  }

  const ext = input.externalAgents?.find((a) => a.id === input.targetId);
  if (ext) {
    const strategy: TaskStrategy = input.requestedStrategy ?? "external";
    if (strategy !== "external") {
      throw new NangoError(
        "INVALID_STATE",
        `External agent '${ext.id}' cannot run strategy '${strategy}'`,
      );
    }
    return {
      agentId: ext.id,
      executorKind: ext.executorKind ?? "a2a",
      strategy: "external",
      approvalMode: null,
      approvalModeSource: null,
    };
  }

  // Allow bare headless workspaces (e.g. unit tests with no agent YAML files) while still
  // enforcing strict strategy validation.
  if (input.workspace.agents.size === 0) {
    const strategy: TaskStrategy = input.requestedStrategy ?? "react";
    if (!allowedBuiltin.has(strategy)) {
      throw new NangoError("INVALID_STATE", `Unknown orchestration strategy: '${strategy}'`);
    }
    return {
      agentId: input.targetId,
      executorKind: "builtin",
      strategy,
      approvalMode: null,
      approvalModeSource: null,
    };
  }

  throw new NangoError("NOT_FOUND", `Agent not found: '${input.targetId}'`);
}
