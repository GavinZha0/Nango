// 4-layer Local Capability Security gateway. See docs/01-architecture/protocol-and-gateway.md.
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  AuthorizedPath,
  CapabilityGrant,
  SecurityCheck,
  SecurityDecision,
  ToolRiskLevel,
} from "@nango/shared";

export interface PolicyRule {
  toolPattern: RegExp;
  action: "allow" | "deny" | "require_approval";
  reason: string;
}

// Resolve symlinks on the nearest existing ancestor so new-file writes cannot escape via symlinked parent dirs.
export function resolveRealPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
    cur = parent;
    if (existsSync(cur)) {
      return join(realpathSync(cur), ...tail);
    }
  }
}

export function isWithinRoot(root: string, target: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const r = norm(resolveRealPath(root));
  const candidate = isAbsolute(target) ? target : resolve(root, target);
  const t = norm(resolveRealPath(candidate));
  return t === r || t.startsWith(r + "\\") || t.startsWith(r + "/");
}

export class SecurityGateway implements SecurityCheck {
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly rules: PolicyRule[] = [];
  private authorizedPaths: AuthorizedPath[] = [];

  setGrant(grant: CapabilityGrant): void {
    this.grants.set(grant.agentId, grant);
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

  evaluateToolCall(req: {
    toolName: string;
    args: unknown;
    agentId: string;
    unattended: boolean;
    workingDir: string | null;
    isWrite?: boolean;
    riskLevel?: ToolRiskLevel;
  }): SecurityDecision {
    const grant = this.grants.get(req.agentId);

    // Layer 1 (Hard Invariant): Per-agent capability allow/deny lists.
    if (grant) {
      if (grant.deniedTools?.includes(req.toolName)) {
        return {
          action: "deny",
          reason: `Tool '${req.toolName}' denied for agent '${req.agentId}'`,
        };
      }
      if (grant.allowedTools && !grant.allowedTools.includes(req.toolName)) {
        return {
          action: "deny",
          reason: `Tool '${req.toolName}' not in allowedTools for agent '${req.agentId}'`,
        };
      }
    }

    // Layer 1 (Hard Invariant): Path jail across workingDir, grant.allowedDirs, and authorizedPaths.
    const allowedRoots: Array<{ path: string; writable: boolean }> = [];
    if (req.workingDir) allowedRoots.push({ path: req.workingDir, writable: true });
    for (const dir of grant?.allowedDirs ?? []) {
      allowedRoots.push({ path: dir, writable: true });
    }
    for (const ap of this.authorizedPaths) {
      allowedRoots.push({ path: ap.path, writable: ap.access === "rw" });
    }

    if (allowedRoots.length > 0 && req.args && typeof req.args === "object") {
      const argObj = req.args as Record<string, unknown>;
      const baseDir = req.workingDir ?? allowedRoots[0]!.path;
      for (const key of ["path", "targetPath", "from", "to", "cwd"] as const) {
        const target = argObj[key];
        if (typeof target !== "string") continue;
        const resolvedTarget = isAbsolute(target) ? target : resolve(baseDir, target);
        const matchingRoots = allowedRoots.filter((r) => isWithinRoot(r.path, resolvedTarget));
        if (matchingRoots.length === 0) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) escapes authorized roots`,
          };
        }
        if (req.isWrite && !matchingRoots.some((r) => r.writable)) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) is inside a read-only authorized directory`,
          };
        }
      }
    }

    // Layer 1/3: Policy rules evaluated by strict precedence (deny > require_approval > allow).
    let policyRequireApproval: string | null = null;
    for (const rule of this.rules) {
      if (!rule.toolPattern.test(req.toolName)) continue;
      if (rule.action === "deny") {
        return { action: "deny", reason: rule.reason };
      }
      if (rule.action === "require_approval" && !policyRequireApproval) {
        policyRequireApproval = rule.reason;
      }
    }

    // Layer 4: 2-tier approval gate (auto | never). Layer 1 invariants above are never bypassed.
    const approvalMode = grant?.approvalMode ?? "auto";
    if (approvalMode === "never") {
      return { action: "allow" };
    }

    if (policyRequireApproval) {
      return { action: "require_approval", reason: policyRequireApproval };
    }

    const risk: ToolRiskLevel = req.riskLevel ?? (req.isWrite ? "high" : "low");
    // SECURITY: Under default 'auto' mode, critical calls and unattended/ungranted writes ALWAYS suspend for approval.
    if (
      risk === "critical" ||
      ((req.isWrite || risk === "high") && (req.unattended || (grant && !grant.allowWrites)))
    ) {
      return {
        action: "require_approval",
        reason: `Tool '${req.toolName}' (${risk}) requires human approval`,
      };
    }

    return { action: "allow" };
  }
}
