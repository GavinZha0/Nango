// Domain-owned Sandbox tool policy guard: sandbox-hard (Python static scan for WASM sandbox).
import type { ToolPolicyGuard, ToolPolicyRequest } from "@nango/shared";
import { scanPythonCode } from "./static-scan.js";

export interface SandboxGuardOptions {
  getSandboxMode?: () => string;
}

export function createSandboxGuards(opts: SandboxGuardOptions = {}): ToolPolicyGuard[] {
  return [
    {
      id: "sandbox-hard",
      stage: "hard",
      checkpoint: "pretool.resource",
      evaluate(req: ToolPolicyRequest) {
        if (req.toolName !== "run_code") return null;
        if (opts.getSandboxMode?.() === "opensandbox") return null;
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        if (args.language === "javascript") return null;
        const code = String(args.code ?? "");
        const scan = scanPythonCode(code);
        if (!scan.ok) {
          return {
            action: "deny",
            reason: scan.reason ?? "Sandbox script rejected by static security scan.",
          };
        }
        return null;
      },
    },
  ];
}
