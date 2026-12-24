// 4-layer Local Capability Security gateway. See docs/01-architecture/protocol-and-gateway.md.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  AuthorizedPath,
  CapabilityGrant,
  DeploymentMode,
  SecurityCheck,
  SecurityDecision,
  ToolPolicyGuard,
  ToolPolicyRequest,
  ToolRiskLevel,
} from "@nango/shared";

export interface PolicyRule {
  toolPattern: RegExp;
  action: "allow" | "deny" | "require_approval";
  reason: string;
}

export const DEFAULT_BLOCKED_PATHS: readonly string[] = [
  join(homedir(), "Nango", "data"),
  join(homedir(), ".nango"),
  join(homedir(), ".ssh"),
  join(homedir(), ".aws"),
  join(homedir(), ".gnupg"),
];

const SENSITIVE_COMMAND_TOKENS = [
  ".nango",
  ".master.key",
  "credentials.enc",
  "/.ssh",
  "\\.ssh",
  "~/.ssh",
  "/.aws",
  "\\.aws",
  "~/.aws",
  "/.gnupg",
  "\\.gnupg",
  "~/.gnupg",
];

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return join(homedir(), p.slice(2));
  }
  return p;
}

// Resolve symlinks on the nearest existing ancestor so new-file writes cannot escape via symlinked parent dirs.
export function resolveRealPath(p: string): string {
  const abs = resolve(expandHome(p));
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
  const candidate = isAbsolute(target) ? target : resolve(expandHome(root), target);
  const t = norm(resolveRealPath(candidate));
  return t === r || t.startsWith(r + "\\") || t.startsWith(r + "/");
}

export class SecurityGateway implements SecurityCheck {
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly rules: PolicyRule[] = [];
  private readonly guards = new Map<string, ToolPolicyGuard>();
  private authorizedPaths: AuthorizedPath[] = [];
  private deploymentMode: DeploymentMode = "local";
  private defaultAllowWrites = false;
  private defaultRoot: string | null = null;
  private readonly pinnedBlockedPaths = new Set<string>(
    DEFAULT_BLOCKED_PATHS.map((p) => resolve(p)),
  );
  private blockedPaths: string[] = [...DEFAULT_BLOCKED_PATHS];
  private writeProtectedPaths: string[] = [];

  setDeploymentMode(mode: DeploymentMode): void {
    this.deploymentMode = mode;
  }

  getDeploymentMode(): DeploymentMode {
    return this.deploymentMode;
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

  pinBlockedPath(path: string): void {
    const abs = resolve(expandHome(path));
    this.pinnedBlockedPaths.add(abs);
    if (!this.blockedPaths.includes(abs)) {
      this.blockedPaths.push(abs);
    }
  }

  setBlockedPaths(paths: readonly string[]): void {
    const merged = new Set<string>(this.pinnedBlockedPaths);
    for (const p of paths) {
      merged.add(resolve(expandHome(p)));
    }
    this.blockedPaths = [...merged];
  }

  setWriteProtectedPaths(paths: readonly string[]): void {
    this.writeProtectedPaths = paths.map((p) => resolve(expandHome(p)));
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

  evaluateToolCall(req: ToolPolicyRequest): SecurityDecision {
    // SECURITY: Layer 1 hard lock — shared team server mode always blocks host shell execution.
    if (this.deploymentMode === "team" && req.toolName === "run_cmd") {
      return {
        action: "deny",
        reason: "Host shell execution (run_cmd) is disabled in team deployment mode",
      };
    }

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

    // Layer 1 (Hard Invariant): Path jail, sensitive path denylist, and workspace control-dir protection.
    const allowedRoots: Array<{ path: string; writable: boolean }> = [];
    if (req.workingDir) allowedRoots.push({ path: req.workingDir, writable: true });
    for (const dir of grant?.allowedDirs ?? []) {
      allowedRoots.push({ path: dir, writable: true });
    }
    for (const ap of this.authorizedPaths) {
      allowedRoots.push({ path: ap.path, writable: ap.access === "rw" });
    }
    if (allowedRoots.length === 0 && this.defaultRoot) {
      allowedRoots.push({ path: this.defaultRoot, writable: true });
    }

    if (req.args && typeof req.args === "object") {
      const argObj = req.args as Record<string, unknown>;
      const baseDir = req.workingDir ?? this.defaultRoot ?? allowedRoots[0]?.path;
      for (const key of ["path", "targetPath", "from", "to", "cwd"] as const) {
        const target = argObj[key];
        if (typeof target !== "string") continue;
        const expanded = expandHome(target);
        const resolvedTarget = isAbsolute(expanded)
          ? resolve(expanded)
          : baseDir
            ? resolve(baseDir, expanded)
            : resolve(expanded);

        // SECURITY: Unconditionally block sensitive credential/key directories even when allowedRoots is empty.
        if (this.blockedPaths.some((bp) => isWithinRoot(bp, resolvedTarget))) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) escapes into blocked sensitive directory`,
          };
        }

        if (
          req.isWrite &&
          this.writeProtectedPaths.some((wp) => isWithinRoot(wp, resolvedTarget))
        ) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) is inside a write-protected workspace control directory`,
          };
        }

        if (allowedRoots.length > 0) {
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

      if (req.toolName === "run_cmd" && typeof argObj.command === "string") {
        const cmdLower = argObj.command.toLowerCase();
        const blockedHit = SENSITIVE_COMMAND_TOKENS.some((tok) => cmdLower.includes(tok));
        const customHit = this.blockedPaths.some((bp) =>
          cmdLower.includes(resolve(bp).toLowerCase()),
        );
        if (blockedHit || customHit) {
          return {
            action: "deny",
            reason: "Command references a blocked sensitive directory or credential file",
          };
        }
      }
    }

    // Layer 1 (Hard Invariant): Registered domain hard guards (never bypassable).
    for (const guard of this.guards.values()) {
      if (guard.stage !== "hard") continue;
      const verdict = guard.evaluate(req);
      if (verdict) return verdict;
    }

    // Layer 1/3: Policy rules & policy guards evaluated by strict precedence (deny > require_approval > allow).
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
    for (const guard of this.guards.values()) {
      if (guard.stage !== "policy") continue;
      const verdict = guard.evaluate(req);
      if (!verdict) continue;
      if (verdict.action === "deny") return verdict;
      if (verdict.action === "require_approval" && !policyRequireApproval) {
        policyRequireApproval = verdict.reason;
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

    const allowWrites = grant ? grant.allowWrites : this.defaultAllowWrites;
    const risk: ToolRiskLevel = req.riskLevel ?? (req.isWrite ? "high" : "low");
    const needsApproval =
      req.requiresApproval === true ||
      risk === "critical" ||
      ((req.isWrite || risk === "high") && (req.unattended || !allowWrites));
    // SECURITY: Under default 'auto' mode, critical/explicit approval and unattended/ungranted writes suspend.
    if (needsApproval) {
      return {
        action: "require_approval",
        reason: `Tool '${req.toolName}' (${risk}) requires human approval`,
      };
    }

    return { action: "allow" };
  }
}
