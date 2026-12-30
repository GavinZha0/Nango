// Central guardrails registration & checkpoint inventory (domain-agnostic; zero tool names).
import type { SecurityGateway } from "@nango/kernel";
import type { SecurityCheckpointId, ToolProvider } from "@nango/shared";

// Non-ToolPolicyGuard checkpoints enforced by runtime / kernel / domain infrastructure.
export const RUNTIME_SECURITY_CHECKPOINTS: readonly SecurityCheckpointId[] = [
  "ingress.identity",
  "ingress.sensitive",
  "pretool.network",
  "exec.host-shell",
  "exec.sandbox",
  "result.untrusted",
  "result.sensitive",
  "egress.sensitive",
];

export function registerProviderGuards(
  security: SecurityGateway,
  providers: Iterable<ToolProvider>,
): void {
  for (const provider of providers) {
    const guards = provider.guards?.();
    if (!guards) continue;
    for (const guard of guards) {
      security.registerGuard(guard);
    }
  }
}
