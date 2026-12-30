// Single source of truth for the 13 security checkpoints along an agent turn.

export type SecurityStage = "ingress" | "pre_tool" | "execution" | "tool_result" | "egress";

// P = platform property, I = always-on invariant, C = configurable guardrail,
// C* = configurable guardrail with a locked always-on built-in core.
export type SecurityNodeKind = "P" | "I" | "C" | "C*";

export type SecurityCheckpointId =
  | "ingress.identity"
  | "ingress.sensitive"
  | "ingress.moderation"
  | "pretool.approval"
  | "pretool.path"
  | "pretool.resource"
  | "pretool.network"
  | "exec.host-shell"
  | "exec.sandbox"
  | "result.untrusted"
  | "result.sensitive"
  | "egress.sensitive"
  | "egress.moderation";

export interface SecurityNodeSpec {
  readonly id: SecurityCheckpointId;
  readonly stage: SecurityStage;
  readonly kind: SecurityNodeKind;
  readonly title: string;
  readonly description: string;
  readonly owner: string;
  readonly planned: boolean;
  readonly configKeys?: readonly string[];
  readonly linkedSettings?: readonly string[];
}

export const SECURITY_CHECKPOINTS: readonly SecurityNodeSpec[] = [
  {
    id: "ingress.identity",
    stage: "ingress",
    kind: "P",
    title: "Identity & Per-User Isolation",
    description:
      "Authenticates HTTP and WebSocket requests (session cookie, Bearer token, or one-time WS ticket) and scopes sessions, tasks, and personal credentials by verified userId.",
    owner: "gateway",
    planned: false,
  },
  {
    id: "ingress.sensitive",
    stage: "ingress",
    kind: "C",
    title: "Input Sensitive Data Protection",
    description:
      "Detects pasted vault secrets, credential formats, and input-scoped privacy rules on incoming user prompts before persistence and model invocation.",
    owner: "guardrails",
    planned: false,
    configKeys: ["guardrails.sensitive.secretDetection", "guardrails.sensitive.rules"],
  },
  {
    id: "ingress.moderation",
    stage: "ingress",
    kind: "C",
    title: "Input Moderation",
    description:
      "Optional decision-model safety classifier for harmful content on interactive user prompts (off by default).",
    owner: "guardrails",
    planned: true,
    configKeys: ["guardrails.moderation.input"],
  },
  {
    id: "pretool.approval",
    stage: "pre_tool",
    kind: "I",
    title: "Tool Authorization & Approval",
    description:
      "Enforces per-agent tool grants (including Smart-mode call_tool, approval resume, and Inspector), risk classification, unattended/tainted write protection, and auto/never approval modes.",
    owner: "kernel",
    planned: false,
    linkedSettings: ["policies.yaml:defaultAllowWrites", "policies.yaml:rules"],
  },
  {
    id: "pretool.path",
    stage: "pre_tool",
    kind: "I",
    title: "Path Protection",
    description:
      "Enforces symlink-safe PathJail roots (ro/rw), pinned sensitive-path denylist (data dir, ~/.ssh, ~/.aws, ~/.gnupg), write-protected control dirs (config/, agents/), and critical-path delete blocks.",
    owner: "kernel",
    planned: false,
    linkedSettings: ["host.authorized_paths", "policies.yaml:blockedPaths"],
  },
  {
    id: "pretool.resource",
    stage: "pre_tool",
    kind: "I",
    title: "Resource Policies",
    description:
      "Domain-owned pre-execution checks: SSH host allow/deny & command policy, SQL AST read-only & table policy, Python sandbox static scan, and local shell command policy.",
    owner: "domains",
    planned: false,
  },
  {
    id: "pretool.network",
    stage: "pre_tool",
    kind: "I",
    title: "Outbound Network Guard",
    description:
      "Blocks non-HTTP(S) schemes, cloud metadata hosts/IPs (incl. encoded IPv4 and IPv4-mapped IPv6), metadata DNS resolutions, and unsafe redirects while allowing localhost and private LAN.",
    owner: "kernel",
    planned: false,
  },
  {
    id: "exec.host-shell",
    stage: "execution",
    kind: "I",
    title: "Host Command Execution",
    description:
      "Controls whether host run_cmd is registered (off by default); child processes run with a stripped environment allowlist.",
    owner: "local-fs",
    planned: false,
    linkedSettings: ["host.shell.enabled", "host.shell.default_shell"],
  },
  {
    id: "exec.sandbox",
    stage: "execution",
    kind: "P",
    title: "Code Sandbox Isolation",
    description:
      "Runs agent code inside Pyodide WASM (--permission subprocess with RSS/timeout caps) or an OpenSandbox container.",
    owner: "sandbox",
    planned: false,
    linkedSettings: ["sandbox.mode"],
  },
  {
    id: "result.untrusted",
    stage: "tool_result",
    kind: "I",
    title: "External Content Injection Defense",
    description:
      "Wraps async inbox/trigger payloads as untrusted tool data via formatInboxAsData() and strips framework control tags from external tool outputs.",
    owner: "guardrails",
    planned: false,
  },
  {
    id: "result.sensitive",
    stage: "tool_result",
    kind: "C*",
    title: "Tool Output Sensitive Data Protection",
    description:
      "Always redacts known vault secrets before tool outputs enter model context or run_event, plus optional tool_result-scoped privacy rules.",
    owner: "guardrails",
    planned: false,
    configKeys: ["guardrails.sensitive.rules"],
  },
  {
    id: "egress.sensitive",
    stage: "egress",
    kind: "C*",
    title: "Output Sensitive Data Protection",
    description:
      "Always redacts known vault secrets across live streams (hold-back stream redactor), persisted messages, and API reads, plus optional output-scoped privacy rules.",
    owner: "guardrails",
    planned: false,
    configKeys: ["guardrails.sensitive.rules"],
  },
  {
    id: "egress.moderation",
    stage: "egress",
    kind: "C",
    title: "Output Moderation",
    description:
      "Optional decision-model safety classifier on assistant replies (post_check or pre_check, off by default).",
    owner: "guardrails",
    planned: true,
    configKeys: ["guardrails.moderation.output"],
  },
] as const;

export const SECURITY_CHECKPOINT_MAP: ReadonlyMap<SecurityCheckpointId, SecurityNodeSpec> = new Map(
  SECURITY_CHECKPOINTS.map((node) => [node.id, node]),
);
