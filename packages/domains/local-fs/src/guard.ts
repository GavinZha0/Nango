// Domain-owned LocalFs tool policy guard: shell-policy (mutating run_cmd requires approval under auto).
import {
  isBuiltinReadOnlyCommand,
  type ToolPolicyGuard,
  type ToolPolicyRequest,
} from "@nango/shared";

export function createLocalFsGuards(): ToolPolicyGuard[] {
  return [
    {
      id: "shell-policy",
      stage: "policy",
      checkpoint: "pretool.resource",
      evaluate(req: ToolPolicyRequest) {
        if (req.toolName !== "run_cmd") return null;
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        const command = String(args.command ?? "");
        if (!command.trim()) return null;

        if (!isBuiltinReadOnlyCommand(command)) {
          const preview = command.length > 120 ? `${command.slice(0, 117)}...` : command;
          return {
            action: "require_approval",
            reason: `Shell command requires confirmation: ${preview}`,
          };
        }
        return null;
      },
    },
  ];
}
