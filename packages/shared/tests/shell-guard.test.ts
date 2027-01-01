import { describe, expect, it } from "vitest";
import {
  DEFAULT_SSH_COMMAND_DENY,
  evaluateShellCommandPolicy,
  isBuiltinReadOnlyCommand,
  tokenizeShellCommand,
} from "../src/index.js";

describe("Shell command guardrails", () => {
  it("classifies safe read-only vs mutating/dangerous commands via table matrix", () => {
    const cases: Array<[string, boolean]> = [
      // Safe read-only commands & pipelines
      ["uptime", true],
      ["ps aux | grep node | wc -l", true],
      ["docker logs api 2>&1 | tail -n 50", true],
      ["kubectl get pods -n prod", true],
      ["find /var/log -name '*.log'", true],
      ["git status && git log -n 5", true],
      ["ls -la /tmp", true],
      ["df -h && free -m", true],
      // Mutating, destructive, redirect, or subshell constructs (must NOT auto-allow as read-only)
      ["find /tmp -delete", false],
      ["cat /etc/hosts > /tmp/out", false],
      ["cat /etc/hosts >> /tmp/out", false],
      ["ls $(whoami)", false],
      ["ls `whoami`", false],
      ["git branch -D main", false],
      ["git push origin main", false],
      ["systemctl restart nginx", false],
      ["rm -rf /tmp/build", false],
      ["chmod 777 /tmp/a", false],
      ["", false],
    ];

    for (const [cmd, expected] of cases) {
      expect(isBuiltinReadOnlyCommand(cmd), `cmd: ${cmd}`).toBe(expected);
    }
  });

  it("blocks chaining bypasses, pipe-to-shell, sudo/regex deny rules, and unterminated quotes", () => {
    // Chaining bypass against custom allowlist is blocked segment-by-segment
    expect(
      evaluateShellCommandPolicy("uptime && rm -rf /tmp/app", {
        commandAllow: ["systemctl restart nginx"],
        commandDeny: DEFAULT_SSH_COMMAND_DENY,
      }).allowed,
    ).toBe(false);

    // Pipe-to-shell obfuscation is blocked
    expect(
      evaluateShellCommandPolicy("echo cm0gLXJmIC8= | base64 -d | sh", {
        commandAllow: [],
        commandDeny: DEFAULT_SSH_COMMAND_DENY,
      }).allowed,
    ).toBe(false);

    // Deny rules match sudo prefix and wildcards/regex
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

    // Built-in read-only merges cleanly with custom commandAllow
    const merged = evaluateShellCommandPolicy("uptime && systemctl restart nginx", {
      commandAllow: ["systemctl restart *"],
      commandDeny: DEFAULT_SSH_COMMAND_DENY,
    });
    expect(merged.allowed).toBe(true);
    expect(merged.readOnly).toBe(false);

    // commandDeny always overrides built-in read-only
    expect(
      evaluateShellCommandPolicy("cat /etc/shadow", {
        commandAllow: [],
        commandDeny: ["/etc/shadow"],
      }).allowed,
    ).toBe(false);

    // Unterminated quote fails closed
    expect(tokenizeShellCommand("echo 'unterminated").unterminatedQuote).toBe(true);
    expect(evaluateShellCommandPolicy("echo 'unterminated", {}).allowed).toBe(false);
  });
});
