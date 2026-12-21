// 4-layer Local Capability Security gateway. See docs/01-architecture/protocol-and-gateway.md.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CapabilityGrant, SecurityCheck, SecurityDecision } from "@nango/shared";

export interface PolicyRule {
  toolPattern: RegExp;
  action: "allow" | "deny" | "require_approval";
  reason: string;
}

// Resolve symlinks on the nearest existing ancestor so new-file writes cannot escape via symlinked parent dirs.
function resolveRealPath(p: string): string {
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

function isWithinRoot(root: string, target: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const r = norm(resolveRealPath(root));
  const t = norm(resolveRealPath(resolve(root, target)));
  return t === r || t.startsWith(r + "\\") || t.startsWith(r + "/");
}

export class SecurityGateway implements SecurityCheck {
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly rules: PolicyRule[] = [];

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

  evaluateToolCall(req: {
    toolName: string;
    args: unknown;
    agentId: string;
    unattended: boolean;
    workingDir: string | null;
    isWrite?: boolean;
  }): SecurityDecision {
    // Layer 2: Capability allow/deny lists per agent.
    const grant = this.grants.get(req.agentId);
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

    // Layer 3: Path jail check (blocks traversal and symlink escapes across common path args).
    if (req.workingDir && req.args && typeof req.args === "object") {
      const argObj = req.args as Record<string, unknown>;
      for (const key of ["path", "targetPath", "from", "to", "cwd"] as const) {
        const target = argObj[key];
        if (typeof target === "string" && !isWithinRoot(req.workingDir, target)) {
          return {
            action: "deny",
            reason: `Path '${target}' (${key}) escapes workingDir '${resolve(req.workingDir)}'`,
          };
        }
      }
    }

    // Layer 3: Explicit policy rules (deny / require_approval short-circuit; allow still respects Layer 4).
    let matchedAllow = false;
    for (const rule of this.rules) {
      if (rule.toolPattern.test(req.toolName)) {
        if (rule.action === "deny" || rule.action === "require_approval") {
          return { action: rule.action, reason: rule.reason };
        }
        matchedAllow = true;
        break;
      }
    }

    // SECURITY: Layer 4 — Unattended/disallowed writes ALWAYS suspend for human approval, even if a rule matched allow.
    if (req.isWrite && (req.unattended || (grant && !grant.allowWrites))) {
      return {
        action: "require_approval",
        reason: `Write tool '${req.toolName}' requires human approval`,
      };
    }

    return matchedAllow ? { action: "allow" } : { action: "allow" };
  }
}
