// 4-layer Local Capability Security gateway. See docs/01-architecture/security-and-guardrails.md.
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type {
  AuthorizedPath,
  CapabilityGrant,
  SecurityCheck,
  SecurityCheckpointId,
  SecurityDecision,
  ToolPolicyGuard,
  ToolPolicyRequest,
  ToolRiskLevel,
} from "@nango/shared";
import {
  SENSITIVE_COMMAND_TOKENS,
  buildDefaultBlockedPaths,
  evaluatePathAccess,
  expandHome,
  isCriticalDeleteTarget,
  type PathOps,
  type PathSemantics,
} from "./path-jail.js";

export interface PolicyRule {
  toolPattern: RegExp;
  action: "allow" | "deny" | "require_approval";
  reason: string;
}

const HOST_PATH_OPS: PathOps = process.platform === "win32" ? win32 : posix;
const DELETE_TOOL_RE = /^(delete|remove|rm|unlink)_/i;
const DELETE_CMD_VERBS = new Set(["rm", "rmdir", "del", "erase", "remove-item"]);

// Built-in checkpoints enforced directly by SecurityGateway (capabilities/approval, PathJail, run_cmd sensitive-path).
export const KERNEL_SECURITY_CHECKPOINTS: readonly SecurityCheckpointId[] = [
  "pretool.approval",
  "pretool.path",
  "pretool.resource",
];

export class SecurityGateway implements SecurityCheck {
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly rules: PolicyRule[] = [];
  private readonly guards = new Map<string, ToolPolicyGuard>();
  private readonly semantics: PathSemantics;
  private readonly pathOps: PathOps;
  private readonly homeDir: string;
  private authorizedPaths: AuthorizedPath[] = [];
  private defaultAllowWrites = false;
  private defaultRoot: string | null = null;
  private readonly pinnedBlockedPaths: Set<string>;
  private blockedPaths: string[];
  private writeProtectedPaths: string[] = [];

  constructor(semantics?: PathSemantics) {
    this.semantics = semantics ?? {};
    this.pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
    this.homeDir = semantics?.homeDir ?? homedir();
    const defaults = buildDefaultBlockedPaths(this.pathOps, this.homeDir);
    this.pinnedBlockedPaths = new Set<string>(defaults);
    this.blockedPaths = [...this.pinnedBlockedPaths];
  }

  setGrant(grant: CapabilityGrant): void {
    this.grants.set(grant.agentId, grant);
  }

  replaceGrants(grants: Iterable<CapabilityGrant>): void {
    this.grants.clear();
    for (const grant of grants) {
      this.grants.set(grant.agentId, grant);
    }
  }

  removeGrant(agentId: string): void {
    this.grants.delete(agentId);
  }

  setDefaultAllowWrites(allow: boolean): void {
    this.defaultAllowWrites = allow;
  }

  setDefaultRoot(dir: string | null): void {
    this.defaultRoot = dir;
  }

  getBlockedPaths(): readonly string[] {
    return this.blockedPaths;
  }

  pinBlockedPath(path: string): void {
    const abs = this.pathOps.resolve(expandHome(path, this.pathOps, this.homeDir));
    this.pinnedBlockedPaths.add(abs);
    if (!this.blockedPaths.includes(abs)) {
      this.blockedPaths.push(abs);
    }
  }

  setBlockedPaths(paths: readonly string[]): void {
    const merged = new Set<string>(this.pinnedBlockedPaths);
    for (const p of paths) {
      merged.add(this.pathOps.resolve(expandHome(p, this.pathOps, this.homeDir)));
    }
    this.blockedPaths = [...merged];
  }

  setWriteProtectedPaths(paths: readonly string[]): void {
    this.writeProtectedPaths = paths.map((p) =>
      this.pathOps.resolve(expandHome(p, this.pathOps, this.homeDir)),
    );
  }

  addRule(rule: PolicyRule): void {
    this.rules.push(rule);
  }

  setRules(rules: readonly PolicyRule[]): void {
    this.rules.length = 0;
    this.rules.push(...rules);
  }

  setAuthorizedPaths(paths: readonly AuthorizedPath[]): void {
    this.authorizedPaths = [...paths];
  }

  registerGuard(guard: ToolPolicyGuard): void {
    this.guards.set(guard.id, guard);
  }

  unregisterGuard(id: string): void {
    this.guards.delete(id);
  }

  listGuards(): ToolPolicyGuard[] {
    return [...this.guards.values()];
  }

  evaluateToolCall(req: ToolPolicyRequest): SecurityDecision {
    const grant = this.grants.get(req.agentId);

    // Layer 1 (Hard Invariant): Per-agent capability allow/deny lists.
    if (grant) {
      if (grant.deniedTools?.includes(req.toolName)) {
        return {
          action: "deny",
          reason: `Tool '${req.toolName}' denied for agent '${req.agentId}'`,
          checkpoint: "pretool.approval",
        };
      }
      if (grant.allowedTools && !grant.allowedTools.includes(req.toolName)) {
        return {
          action: "deny",
          reason: `Tool '${req.toolName}' not in allowedTools for agent '${req.agentId}'`,
          checkpoint: "pretool.approval",
        };
      }
    }

    // Layer 1 (Hard Invariant): Unified PathJail, sensitive denylist, critical delete block, control-dir protection.
    if (req.args && typeof req.args === "object") {
      const argObj = req.args as Record<string, unknown>;
      const isDeleteTool = DELETE_TOOL_RE.test(req.toolName);
      for (const key of ["path", "targetPath", "from", "to", "cwd"] as const) {
        const target = argObj[key];
        if (typeof target !== "string") continue;
        const access = evaluatePathAccess(
          {
            target,
            isWrite: Boolean(req.isWrite || isDeleteTool),
            isDelete: isDeleteTool,
            defaultRoot: this.defaultRoot,
            workingDir: req.workingDir,
            allowedDirs: grant?.allowedDirs,
            authorizedPaths: this.authorizedPaths,
            blockedPaths: this.blockedPaths,
            writeProtectedPaths: this.writeProtectedPaths,
          },
          this.semantics,
        );
        if (!access.allowed) {
          return {
            action: "deny",
            reason: `${access.reason} (${key})`,
            checkpoint: "pretool.path",
          };
        }
      }

      if (req.toolName === "run_cmd" && typeof argObj.command === "string") {
        const cmdLower = argObj.command.toLowerCase();
        const blockedHit = SENSITIVE_COMMAND_TOKENS.some((tok) => cmdLower.includes(tok));
        const customHit = this.blockedPaths.some((bp) =>
          cmdLower.includes(this.pathOps.resolve(bp).toLowerCase()),
        );
        if (blockedHit || customHit) {
          return {
            action: "deny",
            reason: "Command references a blocked sensitive directory or credential file",
            checkpoint: "pretool.resource",
          };
        }
        // SECURITY: Block shell delete commands targeting critical roots (/, ~, workingDir, space).
        const baseDir = req.workingDir ?? this.defaultRoot ?? this.homeDir;
        for (const segment of argObj.command.split(/[|;&\r\n]+/)) {
          const tokens = segment
            .trim()
            .split(/\s+/)
            .map((t) => t.replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          const verbIdx = tokens.findIndex((t) => DELETE_CMD_VERBS.has(t.toLowerCase()));
          if (verbIdx === -1) continue;
          for (const rawTarget of tokens.slice(verbIdx + 1)) {
            if (!rawTarget || rawTarget.startsWith("-")) continue;
            const expanded = expandHome(rawTarget, this.pathOps, this.homeDir);
            const candidate = this.pathOps.isAbsolute(expanded)
              ? this.pathOps.resolve(expanded)
              : this.pathOps.resolve(baseDir, expanded);
            if (
              isCriticalDeleteTarget(
                candidate,
                { workingDir: req.workingDir, defaultRoot: this.defaultRoot },
                this.semantics,
              )
            ) {
              return {
                action: "deny",
                reason: `Deleting critical path '${rawTarget}' via run_cmd is forbidden`,
                checkpoint: "pretool.resource",
              };
            }
          }
        }
      }
    }

    // Layer 1 (Hard Invariant): Registered domain hard guards (never bypassable).
    for (const guard of this.guards.values()) {
      if (guard.stage !== "hard") continue;
      const verdict = guard.evaluate(req);
      if (verdict) {
        if (verdict.action === "allow") return verdict;
        return {
          ...verdict,
          checkpoint: verdict.checkpoint ?? guard.checkpoint,
          guardId: verdict.guardId ?? guard.id,
        };
      }
    }

    // Layer 1/3: Policy rules & policy guards evaluated by strict precedence (deny > require_approval > allow).
    let policyRuleRequireApproval: string | null = null;
    let guardRequireApproval: {
      reason: string;
      checkpoint: SecurityCheckpointId;
      guardId: string;
    } | null = null;
    for (const rule of this.rules) {
      if (!rule.toolPattern.test(req.toolName)) continue;
      if (rule.action === "deny") {
        return { action: "deny", reason: rule.reason, checkpoint: "pretool.approval" };
      }
      if (rule.action === "require_approval" && !policyRuleRequireApproval) {
        policyRuleRequireApproval = rule.reason;
      }
    }
    let guardExplicitAllow = false;
    for (const guard of this.guards.values()) {
      if (guard.stage !== "policy") continue;
      const verdict = guard.evaluate(req);
      if (!verdict) continue;
      if (verdict.action === "deny") {
        return {
          ...verdict,
          checkpoint: verdict.checkpoint ?? guard.checkpoint,
          guardId: verdict.guardId ?? guard.id,
        };
      }
      if (verdict.action === "require_approval" && !guardRequireApproval) {
        guardRequireApproval = {
          reason: verdict.reason,
          checkpoint: verdict.checkpoint ?? guard.checkpoint,
          guardId: verdict.guardId ?? guard.id,
        };
      } else if (verdict.action === "allow") {
        guardExplicitAllow = true;
      }
    }

    // Layer 4: 2-tier approval gate (auto | never). Layer 1 invariants above are never bypassed.
    // SECURITY: Chat-level temporary 'never' override still honors operator-configured policies.yaml
    // require_approval rules; only agent-configured 'never' skips them.
    const approvalMode = req.approvalMode ?? grant?.approvalMode ?? "auto";
    const approvalSource =
      req.approvalModeSource ?? (req.approvalMode !== undefined ? "chat_override" : "agent");

    if (approvalMode === "never") {
      if (approvalSource !== "agent" && policyRuleRequireApproval) {
        return {
          action: "require_approval",
          reason: policyRuleRequireApproval,
          checkpoint: "pretool.approval",
        };
      }
      return { action: "allow" };
    }

    if (policyRuleRequireApproval) {
      return {
        action: "require_approval",
        reason: policyRuleRequireApproval,
        checkpoint: "pretool.approval",
      };
    }
    if (guardRequireApproval) {
      return {
        action: "require_approval",
        reason: guardRequireApproval.reason,
        checkpoint: guardRequireApproval.checkpoint,
        guardId: guardRequireApproval.guardId,
      };
    }

    // Dynamic policy-guard downgrade (e.g. verified read-only SSH command on a worst-case high-risk tool).
    if (guardExplicitAllow) {
      return { action: "allow" };
    }

    // SECURITY: Two risk levels (low | high). Under 'auto', high-risk calls, unattended writes,
    // and writes without allowWrites always suspend for human approval.
    const allowWrites = grant ? grant.allowWrites : this.defaultAllowWrites;
    const risk: ToolRiskLevel = req.riskLevel ?? "low";
    const needsApproval =
      risk === "high" || (Boolean(req.isWrite) && (req.unattended || !allowWrites));
    if (needsApproval) {
      return {
        action: "require_approval",
        reason: `Tool '${req.toolName}' (${risk}) requires human approval`,
        checkpoint: "pretool.approval",
      };
    }

    return { action: "allow" };
  }
}
