import { describe, expect, it } from "vitest";
import {
  DEFAULT_SSH_COMMAND_DENY,
  evaluateShellCommandPolicy,
  isBuiltinReadOnlyCommand,
  tokenizeShellCommand,
} from "../src/index.js";

describe("Shell command guardrails", () => {
  it("detects chaining bypasses, redirects, subshells, and pipe-to-shell while auto-allowing safe read-only", () => {
    // Safe read-only commands & harmless pipelines
    expect(isBuiltinReadOnlyCommand("uptime")).toBe(true);
    expect(isBuiltinReadOnlyCommand("ps aux | grep node | wc -l")).toBe(true);
    expect(isBuiltinReadOnlyCommand("docker logs api 2>&1 | tail -n 50")).toBe(true);
    expect(isBuiltinReadOnlyCommand("kubectl get pods -n prod")).toBe(true);
    expect(isBuiltinReadOnlyCommand("find /var/log -name '*.log'")).toBe(true);
    expect(isBuiltinReadOnlyCommand("git status && git log -n 5")).toBe(true);

    // Non-read-only or dangerous constructs
    expect(isBuiltinReadOnlyCommand("find /tmp -delete")).toBe(false);
    expect(isBuiltinReadOnlyCommand("cat /etc/hosts > /tmp/out")).toBe(false);
    expect(isBuiltinReadOnlyCommand("ls $(whoami)")).toBe(false);
    expect(isBuiltinReadOnlyCommand("git branch -D main")).toBe(false);
    expect(isBuiltinReadOnlyCommand("systemctl restart nginx")).toBe(false);

    // Chaining bypass against custom allowlist is blocked segment-by-segment
    const bypass = evaluateShellCommandPolicy("uptime && rm -rf /tmp/app", {
      commandAllow: ["systemctl restart nginx"],
      commandDeny: DEFAULT_SSH_COMMAND_DENY,
    });
    expect(bypass.allowed).toBe(false);

    // Pipe-to-shell obfuscation is blocked
    const piped = evaluateShellCommandPolicy("echo cm0gLXJmIC8= | base64 -d | sh", {
      commandAllow: [],
      commandDeny: DEFAULT_SSH_COMMAND_DENY,
    });
    expect(piped.allowed).toBe(false);

    // Simple command rules support sudo prefix, wildcards, and /regex/
    expect(
      evaluateShellCommandPolicy("sudo shutdown -h now", {
        commandDeny: DEFAULT_SSH_COMMAND_DENY,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateShellCommandPolicy("mkfs.ext4 /dev/sdb1", {
        commandDeny: DEFAULT_SSH_COMMAND_DENY,
      }).allowed,
    ).toBe(false);

    // Built-in read-only merges seamlessly with custom commandAllow
    const merged = evaluateShellCommandPolicy("uptime && systemctl restart nginx", {
      commandAllow: ["systemctl restart *"],
      commandDeny: DEFAULT_SSH_COMMAND_DENY,
    });
    expect(merged.allowed).toBe(true);
    expect(merged.readOnly).toBe(false);

    // commandDeny always overrides built-in read-only
    const deniedRo = evaluateShellCommandPolicy("cat /etc/shadow", {
      commandAllow: [],
      commandDeny: ["/etc/shadow"],
    });
    expect(deniedRo.allowed).toBe(false);

    // Unterminated quote fails closed
    expect(tokenizeShellCommand("echo 'unterminated").unterminatedQuote).toBe(true);
    expect(evaluateShellCommandPolicy("echo 'unterminated", {}).allowed).toBe(false);
  });
});
