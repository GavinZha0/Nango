// 4-layer Local Capability Security gateway. See docs/01-architecture/protocol-and-gateway.md.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type {
  AuthorizedPath,
  CapabilityGrant,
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

type PathOps = typeof posix;

const HOST_PATH_OPS: PathOps = process.platform === "win32" ? win32 : posix;
const HOST_CASE_INSENSITIVE = process.platform === "win32";

export interface PathSemantics {
  pathOps?: PathOps;
  caseInsensitive?: boolean;
  homeDir?: string;
  realpath?: (p: string) => string;
  exists?: (p: string) => boolean;
}

export const DEFAULT_BLOCKED_PATHS: readonly string[] = [
  HOST_PATH_OPS.join(homedir(), "Nango", "data"),
  HOST_PATH_OPS.join(homedir(), ".nango"),
  HOST_PATH_OPS.join(homedir(), ".ssh"),
  HOST_PATH_OPS.join(homedir(), ".aws"),
  HOST_PATH_OPS.join(homedir(), ".gnupg"),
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

function expandHome(p: string, pathOps: PathOps = HOST_PATH_OPS, home = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return pathOps.join(home, p.slice(2));
  }
  return p;
}

// Resolve symlinks on the nearest existing ancestor so new-file writes cannot escape via symlinked parent dirs.
export function resolveRealPath(p: string, semantics?: PathSemantics): string {
  const pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
  const home = semantics?.homeDir ?? homedir();
  const exists = semantics?.exists ?? existsSync;
  const realpath = semantics?.realpath ?? realpathSync;
  const abs = pathOps.resolve(expandHome(p, pathOps, home));
  if (exists(abs)) return realpath(abs);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = pathOps.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
    cur = parent;
    if (exists(cur)) {
      return pathOps.join(realpath(cur), ...tail);
    }
  }
}

function normalizeForComparison(resolved: string, caseInsensitive: boolean): string {
  const trimmed =
    resolved.length > 1 && !/^[A-Za-z]:[\\/]$/.test(resolved)
      ? resolved.replace(/[/\\]+$/, "")
      : resolved;
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function isWithinRoot(root: string, target: string, semantics?: PathSemantics): boolean {
  const pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
  const caseInsensitive = semantics?.caseInsensitive ?? HOST_CASE_INSENSITIVE;
  const home = semantics?.homeDir ?? homedir();
  const r = normalizeForComparison(resolveRealPath(root, semantics), caseInsensitive);
  const candidate = pathOps.isAbsolute(target)
    ? target
    : pathOps.resolve(expandHome(root, pathOps, home), target);
  const t = normalizeForComparison(resolveRealPath(candidate, semantics), caseInsensitive);
  if (t === r) return true;
  if (r.endsWith("/") || r.endsWith("\\")) return t.startsWith(r);
  return t.startsWith(`${r}\\`) || t.startsWith(`${r}/`);
}

export class SecurityGateway implements SecurityCheck {
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly rules: PolicyRule[] = [];
  private readonly guards = new Map<string, ToolPolicyGuard>();
  private readonly semantics: PathSemantics;
  private readonly pathOps: PathOps;
  private readonly caseInsensitive: boolean;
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
    this.caseInsensitive =
      semantics?.caseInsensitive ??
      (semantics?.pathOps ? semantics.pathOps === win32 : HOST_CASE_INSENSITIVE);
    this.homeDir = semantics?.homeDir ?? homedir();
    const defaults = [
      this.pathOps.join(this.homeDir, "Nango", "data"),
      this.pathOps.join(this.homeDir, ".nango"),
      this.pathOps.join(this.homeDir, ".ssh"),
      this.pathOps.join(this.homeDir, ".aws"),
      this.pathOps.join(this.homeDir, ".gnupg"),
    ];
    this.pinnedBlockedPaths = new Set<string>(defaults.map((p) => this.pathOps.resolve(p)));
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

  evaluateToolCall(req: ToolPolicyRequest): SecurityDecision {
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
    // CONTRACT: defaultRoot (~/Nango/space) is always included in allowedRoots when configured.
    const allowedRoots: Array<{ path: string; writable: boolean }> = [];
    if (this.defaultRoot) allowedRoots.push({ path: this.defaultRoot, writable: true });
    if (req.workingDir) allowedRoots.push({ path: req.workingDir, writable: true });
    for (const dir of grant?.allowedDirs ?? []) {
      allowedRoots.push({ path: dir, writable: true });
    }
    for (const ap of this.authorizedPaths) {
      allowedRoots.push({ path: ap.path, writable: ap.access === "rw" });
    }

    if (req.args && typeof req.args === "object") {
      const argObj = req.args as Record<string, unknown>;
      const baseDir = req.workingDir ?? this.defaultRoot ?? allowedRoots[0]?.path;
      for (const key of ["path", "targetPath", "from", "to", "cwd"] as const) {
        const target = argObj[key];
        if (typeof target !== "string") continue;
        const expanded = expandHome(target, this.pathOps, this.homeDir);
        const resolvedTarget = this.pathOps.isAbsolute(expanded)
          ? this.pathOps.resolve(expanded)
          : baseDir
            ? this.pathOps.resolve(baseDir, expanded)
            : this.pathOps.resolve(expanded);

        // SECURITY: Unconditionally block sensitive credential/key directories even when allowedRoots is empty.
        if (this.blockedPaths.some((bp) => isWithinRoot(bp, resolvedTarget, this.semantics))) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) escapes into blocked sensitive directory`,
          };
        }

        if (
          req.isWrite &&
          this.writeProtectedPaths.some((wp) => isWithinRoot(wp, resolvedTarget, this.semantics))
        ) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) is inside a write-protected workspace control directory`,
          };
        }

        if (allowedRoots.length > 0) {
          const matchingRoots = allowedRoots
            .filter((r) => isWithinRoot(r.path, resolvedTarget, this.semantics))
            .map((r) => ({
              ...r,
              normLen: normalizeForComparison(
                resolveRealPath(r.path, this.semantics),
                this.caseInsensitive,
              ).length,
            }));
          if (matchingRoots.length === 0) {
            return {
              action: "deny",
              reason: `Path '${target}' (${key}) escapes authorized roots`,
            };
          }
          // SECURITY: Most specific root wins, and read-only beats read-write on equal specificity.
          if (req.isWrite) {
            const maxLen = Math.max(...matchingRoots.map((r) => r.normLen));
            const mostSpecific = matchingRoots.filter((r) => r.normLen === maxLen);
            if (!mostSpecific.every((r) => r.writable)) {
              return {
                action: "deny",
                reason: `Path '${target}' (${key}) is inside a read-only authorized directory`,
              };
            }
          }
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
