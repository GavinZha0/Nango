// 4-layer Local Capability Security gateway. See docs/01-architecture/protocol-and-gateway.md.
import { resolve } from "node:path";
import type { CapabilityGrant, SecurityCheck, SecurityDecision } from "@nango/shared";

export interface PolicyRule {
  toolPattern: RegExp;
  action: "allow" | "deny" | "require_approval";
  reason: string;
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
        return { action: "deny", reason: `Tool '${req.toolName}' denied for agent '${req.agentId}'` };
      }
      if (grant.allowedTools && !grant.allowedTools.includes(req.toolName)) {
        return { action: "deny", reason: `Tool '${req.toolName}' not in allowedTools for agent '${req.agentId}'` };
      }
    }

    // Layer 3: Path jail check if args contains a target path.
    if (req.workingDir && req.args && typeof req.args === "object") {
      const target = (req.args as Record<string, unknown>).path;
      if (typeof target === "string") {
        const root = resolve(req.workingDir);
        const resolved = resolve(root, target);
        if (resolved !== root && !resolved.startsWith(root + "\\") && !resolved.startsWith(root + "/")) {
          return { action: "deny", reason: `Path '${target}' escapes workingDir '${root}'` };
        }
      }
    }

    // Layer 3: Explicit policy rules.
    for (const rule of this.rules) {
      if (rule.toolPattern.test(req.toolName)) {
        return { action: rule.action, reason: rule.reason };
      }
    }

    // Layer 4: Unattended writes always suspend for human approval — never silently allow.
    if (req.isWrite && (req.unattended || (grant && !grant.allowWrites))) {
      return {
        action: "require_approval",
        reason: `Write tool '${req.toolName}' requires human approval`,
      };
    }

    return { action: "allow" };
  }
}
