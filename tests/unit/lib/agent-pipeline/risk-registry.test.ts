import { describe, expect, it } from "vitest";

import {
  evaluateToolRisk,
  isReadOnlyLocalCommand,
} from "@/lib/agent-pipeline/risk-registry";
import { toolApprovalMiddleware } from "@/lib/agent-pipeline/middlewares";
import type { MiddlewareContext } from "@/lib/agent-pipeline/types";

describe("evaluateToolRisk — Builtin tools", () => {
  it("evaluates read-only builtin tools as low risk", () => {
    const res = evaluateToolRisk("generate_echarts_config");
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("none");
  });

  it("evaluates web_search as low risk", () => {
    const res = evaluateToolRisk("web_search");
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("read");
  });

  it("evaluates run_code_in_sandbox as low risk", () => {
    const res = evaluateToolRisk("run_code_in_sandbox");
    expect(res.riskLevel).toBe("low");
  });

  it("evaluates run_skill_script as low risk", () => {
    const res = evaluateToolRisk("run_skill_script");
    expect(res.riskLevel).toBe("low");
  });

  it("evaluates ssh_push_file as high risk and ssh_pull_file as low risk", () => {
    const pushRes = evaluateToolRisk("ssh_push_file");
    expect(pushRes.riskLevel).toBe("high");
    expect(pushRes.sideEffects).toBe("write");

    const pullRes = evaluateToolRisk("ssh_pull_file");
    expect(pullRes.riskLevel).toBe("low");
    expect(pullRes.sideEffects).toBe("write");
  });

  it("lowers run_ssh_command base risk to low when SSH host has commandAllow, while still escalating dangerous commands to critical", () => {
    const normalAllowed = evaluateToolRisk(
      "run_ssh_command",
      { serverName: "web-1", command: "uptime" },
      undefined,
      { sshHasAllowlist: true },
    );
    expect(normalAllowed.riskLevel).toBe("low");

    const destructiveAllowed = evaluateToolRisk(
      "run_ssh_command",
      { serverName: "web-1", command: "rm -rf /tmp/foo" },
      undefined,
      { sshHasAllowlist: true },
    );
    expect(destructiveAllowed.riskLevel).toBe("critical");
    expect(destructiveAllowed.dynamicallyEscalated).toBe(true);
  });

  it("evaluates generate_bento_slides as low risk with none sideEffects", () => {
    const res = evaluateToolRisk("generate_bento_slides");
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("none");
  });

  it("evaluates edit_bento_slides as low risk by default", () => {
    const res = evaluateToolRisk("edit_bento_slides");
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("write");
  });

  it("evaluates read_file as a low-risk read", () => {
    const res = evaluateToolRisk("read_file", { path: "notes.md" });
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("read");
  });

  it("evaluates both knowledge tools as low-risk reads", () => {
    for (const name of ["list_kb_pages", "read_kb_page"]) {
      const res = evaluateToolRisk(name, { kb_name: "x-manual" });
      expect(res.riskLevel).toBe("low");
      expect(res.sideEffects).toBe("read");
    }
  });

  it("evaluates read-only skill discovery tools as low-risk reads", () => {
    for (const name of ["get_skill", "list_skill_files", "get_skill_file"]) {
      const res = evaluateToolRisk(name, { name: "demo-skill" });
      expect(res.riskLevel).toBe("low");
      expect(res.sideEffects).toBe("read");
    }
  });

  it("evaluates write_file as high risk", () => {
    const res = evaluateToolRisk("write_file", { path: "notes.md", content: "x" });
    expect(res.riskLevel).toBe("high");
    expect(res.sideEffects).toBe("write");
  });

  it("evaluates edit_file with the same high risk posture as write_file", () => {
    const res = evaluateToolRisk("edit_file", {
      path: "notes.md",
      old_string: "a",
      new_string: "b",
    });
    expect(res.riskLevel).toBe("high");
    expect(res.sideEffects).toBe("write");
  });

  it("evaluates download_file as high risk", () => {
    const res = evaluateToolRisk("download_file", {
      url: "https://example.com/a.txt",
      target_path: "a.txt",
    });
    expect(res.riskLevel).toBe("high");
    expect(res.sideEffects).toBe("write");
  });

  it("evaluates create_folder as low risk", () => {
    const res = evaluateToolRisk("create_folder", { path: "inbox/debian" });
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("write");
  });

  it("evaluates schedule mutation tools as high risk", () => {
    for (const name of ["create_schedule", "update_schedule", "delete_schedule"]) {
      const res = evaluateToolRisk(name, {});
      expect(res.riskLevel).toBe("high");
    }
  });
});

describe("evaluateToolRisk — MCP Annotations", () => {
  it("honors MCP readOnlyHint: true", () => {
    const res = evaluateToolRisk("custom_mcp_tool", {}, { readOnlyHint: true });
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("read");
  });

  it("honors MCP destructiveHint: true", () => {
    const res = evaluateToolRisk("custom_mcp_tool", {}, { destructiveHint: true });
    expect(res.riskLevel).toBe("critical");
    expect(res.sideEffects).toBe("destructive");
  });

  it("defaults unannotated MCP tools to low risk", () => {
    const res = evaluateToolRisk("unannotated_tool", {});
    expect(res.riskLevel).toBe("low");
  });
});

describe("evaluateToolRisk — Dynamic assessArgs", () => {
  it("escalates SSH command with dangerous pattern (rm -rf) to critical", () => {
    const res = evaluateToolRisk("run_ssh_command", { command: "rm -rf /tmp/data" });
    expect(res.riskLevel).toBe("critical");
    expect(res.sideEffects).toBe("destructive");
    expect(res.dynamicallyEscalated).toBe(true);
  });

  it("escalates SQL query with write pattern (DELETE FROM) to high", () => {
    const res = evaluateToolRisk("extract_dataset_by_sql", { sql_text: "DELETE FROM users WHERE id = 1" });
    expect(res.riskLevel).toBe("high");
    expect(res.sideEffects).toBe("write");
  });

  it("keeps SQL SELECT query as low risk", () => {
    const res = evaluateToolRisk("extract_dataset_by_sql", { sql_text: "SELECT * FROM users" });
    expect(res.riskLevel).toBe("low");
  });

  it("does not falsely escalate read-only SELECT containing REPLACE() or write-keyword literals", () => {
    const res = evaluateToolRisk("extract_dataset_by_sql", {
      sql_text: "SELECT REPLACE(name, 'a', 'b') AS clean FROM users WHERE action = 'delete'",
    });
    expect(res.riskLevel).toBe("low");
    expect(res.dynamicallyEscalated).toBe(false);
  });

  it("honors pre-computed sqlIsWrite option from Layer 1 Pre-Check", () => {
    const writeRes = evaluateToolRisk(
      "extract_dataset_by_sql",
      { sql_text: "SELECT 1" },
      undefined,
      { sqlIsWrite: true },
    );
    expect(writeRes.riskLevel).toBe("high");
    expect(writeRes.dynamicallyEscalated).toBe(true);

    const readRes = evaluateToolRisk(
      "extract_dataset_by_sql",
      { sql_text: "DELETE FROM users" },
      undefined,
      { sqlIsWrite: false },
    );
    expect(readRes.riskLevel).toBe("low");
  });

  it("treats a reviewed skill SQL script as a low-risk read", () => {
    const res = evaluateToolRisk("run_skill_sql_script", {
      name: "sales-report",
      filename: "reports/sales.sql",
      dataSourceName: "prod_pg",
      datasetName: "sales",
    });
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("read");
  });

  it("escalates edit_bento_slides with action=delete to high risk", () => {
    const res = evaluateToolRisk("edit_bento_slides", {
      outcome_id: "deck-1",
      action: "delete",
      target_slide_ids: ["s1"],
    });
    expect(res.riskLevel).toBe("high");
    expect(res.sideEffects).toBe("destructive");
    expect(res.reason).toBe("Deleting slides from presentation");
  });

  it("escalates edit_bento_slides with stringified JSON action=delete to high risk", () => {
    const res = evaluateToolRisk(
      "edit_bento_slides",
      JSON.stringify({ outcome_id: "deck-1", action: "delete", target_slide_ids: ["s1"] }),
    );
    expect(res.riskLevel).toBe("high");
    expect(res.sideEffects).toBe("destructive");
  });

  it("keeps edit_bento_slides with action=replace/insert as low risk", () => {
    const resReplace = evaluateToolRisk("edit_bento_slides", {
      outcome_id: "deck-1",
      action: "replace",
      slides: [{ id: "s1", title: "Updated" }],
    });
    expect(resReplace.riskLevel).toBe("low");

    const resInsert = evaluateToolRisk("edit_bento_slides", {
      outcome_id: "deck-1",
      action: "insert",
      slides: [{ id: "s2", title: "New" }],
    });
    expect(resInsert.riskLevel).toBe("low");
  });
});

describe("G20 Headless Deny in toolApprovalMiddleware", () => {
  it("blocks tools requiring manual approval when ctx.isHeadless is true", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      isHeadless: true,
      userId: "u1",
      metadata: {},
    };

    const decision = await mw.wrapToolCall(
      ctx,
      { toolName: "run_ssh_command", args: { command: "rm -rf /" } },
      async () => "ok",
    );

    expect(decision).toEqual({
      isError: true,
      toolName: "run_ssh_command",
      code: "POLICY_DENIED",
      message: "Headless execution denied by policy",
    });
  });

  it("allows low risk tools in headless mode", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      isHeadless: true,
      userId: "u1",
      metadata: {},
    };

    const result = await mw.wrapToolCall(
      ctx,
      { toolName: "web_search", args: { query: "hello" } },
      async () => "search-results",
    );

    expect(result).toBe("search-results");
  });

  it("denies low-risk tools immediately in headless mode when approvalMode is always (never hangs)", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "always", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      isHeadless: true,
      runId: "run-headless-1",
      userId: "u1",
      metadata: {},
    };

    const decision = await mw.wrapToolCall(
      ctx,
      { toolName: "read_file", args: { path: "notes.md" } },
      async () => "file-content",
    );

    expect(decision).toEqual({
      isError: true,
      toolName: "read_file",
      code: "POLICY_DENIED",
      message: "Headless execution denied by policy",
    });
  });

  it("allows non-critical tools like write_file in headless mode when approvalMode is explicitly never", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "never", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      isHeadless: true,
      runId: "run-headless-2",
      userId: "u1",
      metadata: {},
    };

    const result = await mw.wrapToolCall(
      ctx,
      { toolName: "write_file", args: { path: "report.md", content: "ok" } },
      async () => "written",
    );

    expect(result).toBe("written");
  });

  it("skips approval and headless deny in never mode even for critical commands (hard policies remain the floor)", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "never", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      isHeadless: true,
      runId: "run-headless-3",
      userId: "u1",
      metadata: {},
    };

    const result = await mw.wrapToolCall(
      ctx,
      { toolName: "run_ssh_command", args: { command: "rm -rf /tmp/cache" } },
      async () => "ok",
    );

    expect(result).toBe("ok");
  });

  it("allows delete_file in headless mode when approvalMode is explicitly never (scheduled workspace cleanup)", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "never", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      isHeadless: true,
      runId: "run-headless-cleanup",
      userId: "u1",
      metadata: {},
    };

    const result = await mw.wrapToolCall(
      ctx,
      { toolName: "delete_file", args: { path: "logs/old.log" } },
      async () => ({ ok: true }),
    );

    expect(result).toEqual({ ok: true });
  });

  it("classifies fetch_calendar_events as low risk", () => {
    const res = evaluateToolRisk("fetch_calendar_events");
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("read");
  });
});

describe("evaluateToolRisk — run_skill_script_on_ssh", () => {
  const base = { name: "k8s_ops", filename: "probe.sh", serverName: "prod-01" };

  it("registers as low / write (no approval for safe args)", () => {
    const res = evaluateToolRisk("run_skill_script_on_ssh", base);
    expect(res.riskLevel).toBe("low");
    expect(res.sideEffects).toBe("write");
  });

  it("escalates to critical when a caller argument matches a dangerous SSH pattern", () => {
    for (const args of [["rm -rf /"], ["hello; shutdown -h now"], ["-f", "kill 9"]]) {
      const res = evaluateToolRisk("run_skill_script_on_ssh", { ...base, args });
      expect(res.riskLevel).toBe("critical");
      expect(res.sideEffects).toBe("destructive");
      expect(res.dynamicallyEscalated).toBe(true);
      expect(res.reason).toContain("dangerous operation");
    }
  });

  // CONTRACT: the reviewed script bytes are never pattern-scanned — legitimate
  // operational scripts contain verbs like `rm`. Only `args` is LLM-authored.
  it("ignores dangerous text outside the args array", () => {
    const res = evaluateToolRisk("run_skill_script_on_ssh", {
      ...base,
      command: "rm -rf /",
      scriptText: "rm -rf /",
      args: ["--verbose"],
    });
    expect(res.riskLevel).toBe("low");
  });

  it("tolerates missing or malformed args arrays", () => {
    for (const args of [undefined, "rm -rf /", [null, 42], []]) {
      const res = evaluateToolRisk("run_skill_script_on_ssh", { ...base, args });
      expect(res.riskLevel).toBe("low");
    }
  });
});

describe("evaluateToolRisk — run_ssh_command patterns (A.2)", () => {
  it("keeps non-destructive commands with --format, --rm, --cap-drop, mv, or plain compose down at high", () => {
    const safeCmds = [
      "podman ps --format '{{.Names}}'",
      "docker run --rm alpine echo ok",
      "docker run --cap-drop=ALL alpine id",
      "podman compose down",
      "kubectl get pods --format=json",
      "mv app.log app.log.bak",
    ];
    for (const command of safeCmds) {
      const res = evaluateToolRisk("run_ssh_command", { serverName: "prod-01", command });
      expect(res.riskLevel).toBe("high");
    }
  });

  it("escalates destructive commands to critical", () => {
    const destructiveCmds = [
      "rm -rf /tmp/data",
      "docker rmi my-image:latest",
      "unlink /var/run/app.sock",
      "shred -u secret.key",
      "docker system prune -af",
      "podman compose down -v",
      "podman compose down --volumes",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git checkout -- .",
      "git push -f origin main",
      "kubectl scale deploy/web --replicas=0",
      "mkfs.ext4 /dev/sdb",
      "dd if=/dev/zero of=/dev/sdb bs=1M",
      "poweroff",
    ];
    for (const command of destructiveCmds) {
      const res = evaluateToolRisk("run_ssh_command", { serverName: "prod-01", command });
      expect(res.riskLevel).toBe("critical");
      expect(res.sideEffects).toBe("destructive");
      expect(res.dynamicallyEscalated).toBe(true);
    }
  });
});

describe("evaluateToolRisk — run_local_command read-only downgrade & escalation", () => {
  it("classifies conservative read-only local commands as low risk", () => {
    const readOnlyCmds = [
      "git status",
      "git status -s",
      "git --no-pager diff --stat",
      "git -C apps/web log -n 10 --oneline",
      "git branch",
      "git branch --show-current",
      "git branch -a -v",
      "git tag -l",
      "git remote -v",
      "git stash list",
      "git config --get user.name",
      "ls -la",
      "dir",
      "pwd",
      "Get-ChildItem src",
      "Get-Location",
      "rg TODO src",
      "grep -rn foo src",
      "which uvx",
      "where.exe git",
      "Get-Command python",
      "node -v",
      "python3 --version",
      "uvx --version",
      "git --version",
      "command -v node",
    ];
    for (const command of readOnlyCmds) {
      expect(isReadOnlyLocalCommand(command)).toBe(true);
      const res = evaluateToolRisk("run_local_command", { command });
      expect(res.riskLevel).toBe("low");
      expect(res.sideEffects).toBe("read");
      expect(res.dynamicallyEscalated).toBe(false);
    }
  });

  it("keeps mutating, chained, redirected, or ambiguous local commands at high risk", () => {
    const highRiskCmds = [
      "git commit -m 'msg'",
      "git push origin main",
      "git branch new-feature",
      "git branch -m old new",
      "git tag v1.0.0",
      "git remote add origin https://example.com/repo.git",
      "git config user.name Alice",
      "git diff --output=patch.txt",
      "git status > status.txt",
      "git status && pnpm install",
      "ls -la | sh",
      "ls $(whoami)",
      "ls `whoami`",
      "pnpm test",
      "python script.py",
      "curl -v https://example.com",
      "env",
    ];
    for (const command of highRiskCmds) {
      expect(isReadOnlyLocalCommand(command)).toBe(false);
      const res = evaluateToolRisk("run_local_command", { command });
      expect(res.riskLevel).toBe("high");
    }
  });

  it("still escalates dangerous local commands to critical even with a read-only prefix", () => {
    const criticalCmds = [
      "rm -rf ./tmp",
      "Remove-Item -Recurse ./tmp",
      "git reset --hard HEAD~1",
      "git status && rm -rf ./tmp",
      "git branch -D main",
    ];
    for (const command of criticalCmds) {
      expect(isReadOnlyLocalCommand(command)).toBe(false);
      const res = evaluateToolRisk("run_local_command", { command });
      expect(res.riskLevel).toBe(
        command === "git branch -D main" ? "high" : "critical",
      );
    }
  });
});
