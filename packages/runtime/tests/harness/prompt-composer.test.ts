import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  composePromptBlocks,
  createRuntime,
  saveAgentFile,
  saveSkillFile,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-prompt-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("PromptComposer & Prompt Preview API (T4)", () => {
  it("orders slots deterministically, gates blocks by mounted tools, and enforces per-block char caps", () => {
    const composed = composePromptBlocks(
      [
        {
          id: "user.profile",
          slot: "user",
          placement: "system",
          text: "User's preferred name: Alice",
        },
        {
          id: "data.paths",
          slot: "capabilities",
          placement: "system",
          title: "Extracted Dataset Convention",
          text: "Parquet files live at ./tmp/data/<dataset>/",
          requiresTools: ["extract_dataset_by_sql"],
          requiresAllTools: ["run_code"],
        },
        {
          id: "skills.catalog",
          slot: "capabilities",
          placement: "system",
          title: "Available Skills",
          text: "S".repeat(500),
          requiresTools: ["read_skill"],
          maxChars: 120,
          overflowHint: "use read_skill",
        },
        {
          id: "ssh.catalog",
          slot: "capabilities",
          placement: "system",
          title: "Available SSH Hosts",
          text: "- `prod-01`",
          requiresTools: ["run_ssh_command"],
        },
        {
          id: "agent.instructions",
          slot: "instructions",
          placement: "system",
          text: "You are a helpful engineer.",
        },
        {
          id: "time.current",
          slot: "time",
          placement: "turn",
          text: "Current time: 2026-12-29T20:00:00+08:00 (Asia/Shanghai)",
        },
      ],
      new Set(["read_skill", "extract_dataset_by_sql"]),
    );

    // ssh.catalog dropped (run_ssh_command not mounted); data.paths dropped (run_code missing).
    const systemIds = composed.blocks.filter((b) => b.placement === "system").map((b) => b.id);
    expect(systemIds).toEqual(["agent.instructions", "skills.catalog", "user.profile"]);

    const skillsBlock = composed.blocks.find((b) => b.id === "skills.catalog")!;
    expect(skillsBlock.truncated).toBe(true);
    expect(skillsBlock.text).toContain("use read_skill");
    expect(composed.turnContext).toContain("Current time: 2026-12-29T20:00:00+08:00");
    expect(composed.totalChars).toBeGreaterThan(0);
    expect(composed.totalTokenEstimate).toBeGreaterThan(0);

    // When run_code is also mounted, data.paths passes requiresAllTools.
    const withRunCode = composePromptBlocks(
      [
        {
          id: "data.paths",
          slot: "capabilities",
          placement: "system",
          title: "Extracted Dataset Convention",
          text: "Parquet files live at ./tmp/data/<dataset>/",
          requiresTools: ["extract_dataset_by_sql"],
          requiresAllTools: ["run_code"],
        },
      ],
      new Set(["extract_dataset_by_sql", "run_code"]),
    );
    expect(withRunCode.blocks.map((b) => b.id)).toEqual(["data.paths"]);
  });

  it("serves GET /api/agents/:id/prompt-preview with built-in agents.catalog, delegation.guide, and tool gating", async () => {
    const homeDir = makeTemp();
    const rt = createRuntime({ homeDir, watchWorkspace: false, warmUp: false });

    try {
      saveSkillFile(rt.spaceDir, "deploy-guide", {
        name: "Deploy Guide",
        description: "Production rollout checklist",
        body: "# Deploy\nRun smoke tests.",
      });
      saveAgentFile(rt.spaceDir, "specialist", {
        name: "DB Specialist",
        description: "Optimizes SQL queries",
        role: "specialist",
        strategy: "react",
        systemPrompt: "You tune databases.",
        credentialId: "llm-1",
        model: "gpt-4o",
      });
      saveAgentFile(rt.spaceDir, "lead", {
        name: "Lead Supervisor",
        description: "Coordinates specialists",
        role: "supervisor",
        strategy: "supervisor",
        systemPrompt: "You coordinate work.",
        skills: ["deploy-guide"],
        credentialId: "llm-1",
        model: "gpt-4o",
      });
      saveAgentFile(rt.spaceDir, "no-skill-reader", {
        name: "Restricted",
        role: "specialist",
        strategy: "react",
        systemPrompt: "Restricted agent.",
        skills: ["deploy-guide"],
        deniedTools: ["read_skill", "read_skill_file"],
        credentialId: "llm-1",
        model: "gpt-4o",
      });
      rt.workspace.reload();

      const { token } = rt.auth.setup({
        email: "alice@example.com",
        displayName: "Alice",
        password: "test-password-123",
      });
      const authHeaders = { Authorization: `Bearer ${token}` };

      // 1. Supervisor preview includes skills.catalog, agents.catalog (with built-in specialist), delegation.guide, and time.current.
      const res = await rt.gateway.app.request("/api/agents/lead/prompt-preview?timezone=UTC", {
        headers: authHeaders,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        agentId: string;
        mountedTools: string[];
        system: string;
        turnContext: string;
        blocks: Array<{ id: string; placement: string; chars: number }>;
      };
      expect(body.agentId).toBe("lead");
      expect(body.mountedTools).toContain("delegate");
      expect(body.mountedTools).toContain("read_skill");
      expect(body.mountedTools).toContain("get_current_datetime");
      const blockIds = body.blocks.map((b) => b.id);
      expect(blockIds).toContain("agent.instructions");
      expect(blockIds).toContain("skills.catalog");
      expect(blockIds).toContain("agents.catalog");
      expect(blockIds).toContain("delegation.guide");
      expect(blockIds).toContain("time.current");
      expect(body.system).toContain("`specialist` (DB Specialist)");
      expect(body.system).not.toContain("`lead` (Lead Supervisor)"); // never lists self
      expect(body.turnContext).toContain("(UTC)");

      // 2. When read_skill & read_skill_file are denied, skills.catalog is gated out even though skill is bound.
      const gatedRes = await rt.gateway.app.request("/api/agents/no-skill-reader/prompt-preview", {
        headers: authHeaders,
      });
      expect(gatedRes.status).toBe(200);
      const gatedBody = (await gatedRes.json()) as { blocks: Array<{ id: string }> };
      expect(gatedBody.blocks.map((b) => b.id)).not.toContain("skills.catalog");

      // 3. Unknown agent returns 404.
      const missingRes = await rt.gateway.app.request("/api/agents/ghost/prompt-preview", {
        headers: authHeaders,
      });
      expect(missingRes.status).toBe(404);

      // 4. Non-admin member cannot enable trustInstructions on MCP servers; untrusted server instructions are never injected.
      const member = rt.auth.createUser({
        email: "bob@example.com",
        displayName: "Bob",
        tempPassword: "member-password-123",
        role: "member",
      });
      rt.auth.changePassword(member.userId, "member-password-123", "member-final-password-123");
      const memberLogin = rt.auth.login(member.email, "member-final-password-123");
      const memberHeaders = {
        Authorization: `Bearer ${memberLogin.token}`,
        "Content-Type": "application/json",
      };
      const denyTrustRes = await rt.gateway.app.request("/api/workspace/mcp/docs-mcp", {
        method: "PUT",
        headers: memberHeaders,
        body: JSON.stringify({
          transport: "streamable-http",
          url: "http://127.0.0.1:9999/mcp",
          enabled: true,
          trustInstructions: true,
        }),
      });
      expect(denyTrustRes.status).toBe(403);
      expect(await denyTrustRes.text()).toMatch(/Admin role required/i);

      // Member can save MCP config when trustInstructions stays false, and promptBlocks skips untrusted servers.
      const okSaveRes = await rt.gateway.app.request("/api/workspace/mcp/docs-mcp", {
        method: "PUT",
        headers: memberHeaders,
        body: JSON.stringify({
          transport: "streamable-http",
          url: "http://127.0.0.1:9999/mcp",
          enabled: true,
        }),
      });
      expect(okSaveRes.status).toBe(200);
      const untrustedBlocks = rt.mcpHub.promptBlocks(
        { agentId: "lead", allowWrites: false },
        new Set(["call_tool"]),
      );
      expect(untrustedBlocks).toEqual([]);
      // 5. plan_execute preview exposes planning / execution / synthesis phases matching live execution tools & instructions.
      saveAgentFile(rt.spaceDir, "planner", {
        name: "Release Planner",
        role: "supervisor",
        strategy: "plan_execute",
        systemPrompt: "You plan complex rollouts.",
        skills: ["deploy-guide"],
        credentialId: "llm-1",
        model: "gpt-4o",
      });
      rt.workspace.reload();

      const planPreviewRes = await rt.gateway.app.request(
        "/api/agents/planner/prompt-preview?phase=planning",
        { headers: authHeaders },
      );
      expect(planPreviewRes.status).toBe(200);
      const planPreview = (await planPreviewRes.json()) as {
        phase: string;
        availablePhases: string[];
        mountedTools: string[];
        system: string;
      };
      expect(planPreview.phase).toBe("planning");
      expect(planPreview.availablePhases).toEqual(["planning", "execution", "synthesis"]);
      expect(planPreview.mountedTools).toEqual(["ask", "submit_plan", "suggest_replies"]);
      expect(planPreview.system).toContain("submit_plan");
      expect(planPreview.system).not.toContain("Deploy Guide");

      const synthPreviewRes = await rt.gateway.app.request(
        "/api/agents/planner/prompt-preview?phase=synthesis",
        { headers: authHeaders },
      );
      expect(synthPreviewRes.status).toBe(200);
      const synthPreview = (await synthPreviewRes.json()) as {
        phase: string;
        mountedTools: string[];
        system: string;
      };
      expect(synthPreview.phase).toBe("synthesis");
      expect(synthPreview.mountedTools).toEqual(["ask", "suggest_replies"]);
      expect(synthPreview.system).toContain("Synthesize the plan step results");
    } finally {
      await rt.stop();
    }
  });
});
