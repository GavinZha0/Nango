import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuiltinExecutor,
  ConfigStore,
  CredentialVault,
  LocalAuthManager,
  RuntimeGateway,
  WorkspaceManager,
  createReactStrategy,
  resolveLanguageModel,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-p13a-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("P1.3A foundation: config, credentials, session history, ToolRegistry, local-fs & mcp helpers", () => {
  it("persists config, encrypts credentials at rest, exposes REST APIs, and queries session history", async () => {
    const root = makeTemp();
    const dataDir = join(root, "data");
    const spaceDir = join(root, "NangoSpace");

    const kernel = new NangoKernel({ dataDir });
    const workspace = new WorkspaceManager(spaceDir);
    const config = new ConfigStore(spaceDir);
    const vault = new CredentialVault(dataDir);
    const auth = new LocalAuthManager(dataDir);

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: (agentId) =>
          resolveLanguageModel({ agent: workspace.getSnapshot().agents.get(agentId), vault }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const gw = new RuntimeGateway({ kernel, workspace, auth, config, vault });
    const { url } = await gw.start(0);

    try {
      const { token, user } = auth.setup({
        email: "gavin@example.com",
        displayName: "Gavin",
        password: "secret-123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. Config GET & PATCH persisted to ~/NangoSpace/config/settings.yaml
      const patchCfg = await fetch(`${url}/api/config`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ "mcp.discovery_timeout_sec": 25 }),
      });
      expect(patchCfg.status).toBe(200);
      expect(config.reload()["mcp.discovery_timeout_sec"]).toBe(25);

      // 2. Credential vault encrypts secrets at rest and never leaks plaintext over REST
      const rawSecret = "sk-super-secret-value-9999";
      const createCred = await fetch(`${url}/api/credentials`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "OpenAI Main",
          serviceType: "llm",
          authType: "api_key",
          provider: "openai",
          payload: { key: rawSecret },
        }),
      });
      expect(createCred.status).toBe(201);
      const { item } = (await createCred.json()) as {
        item: { id: string; authType: string; metadata: { keyPreview?: string }; secret?: string };
      };
      expect(item.secret).toBeUndefined();
      expect(item.authType).toBe("api_key");
      expect(item.metadata.keyPreview).toBe("…9999");

      // Encrypted file on disk must never contain plaintext secret
      const diskText = readFileSync(vault.filePath, "utf8");
      expect(diskText).not.toContain(rawSecret);
      expect(vault.resolveSecret(item.id)?.secret).toBe(rawSecret);

      // Unlocking secrets requires re-verifying login password
      const badUnlock = await fetch(`${url}/api/credentials/unlock`, {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "wrong-password" }),
      });
      expect(badUnlock.status).toBe(401);
      const okUnlock = await fetch(`${url}/api/credentials/unlock`, {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "secret-123" }),
      });
      expect(okUnlock.status).toBe(200);
      const unlocked = (await okUnlock.json()) as {
        secrets: Record<string, Record<string, string>>;
        ttlSec: number;
      };
      expect(unlocked.secrets[item.id]?.key).toBe(rawSecret);
      expect(unlocked.ttlSec).toBe(300);

      // P0-7: /api/credentials/probe enforces outbound SSRF guard (blocks cloud metadata & non-HTTP schemes)
      const metaProbe = await fetch(`${url}/api/credentials/probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ baseUrl: "http://169.254.169.254/latest/meta-data" }),
      });
      expect(metaProbe.status).toBe(400);
      const fileProbe = await fetch(`${url}/api/credentials/probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ baseUrl: "file:///etc/passwd" }),
      });
      expect(fileProbe.status).toBe(400);

      // P0-4: Unregistered schedule targetType (workflow / test_suite) is rejected with HTTP 400
      const badSchedule = await fetch(`${url}/api/workspace/schedules/bad-suite`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          name: "Nightly Suite",
          targetType: "test_suite",
          targetId: "suite_1",
          startAt: "2027-01-01T00:00:00Z",
          timezone: "UTC",
        }),
      });
      expect(badSchedule.status).toBe(400);

      // Model resolver requires explicit agent credential + model (OpenAI-compatible & Anthropic)
      const resolvedModel = resolveLanguageModel({
        agent: {
          id: "coder",
          name: "Coder",
          role: "specialist",
          credentialId: "OpenAI Main",
          model: "gpt-4o",
          strategy: "react",
          temperature: 0.3,
          maxSteps: 30,
          toolTimeoutSec: 60,
          allowWrites: false,
          approvalMode: "auto",
          mcpServers: [],
          toolGroups: [],
          toolDiscoveryMode: "direct",
          skills: [],
          kbs: [],
          sshHosts: [],
          dataSources: [],
          systemPrompt: "",
          sourcePath: "",
        },
        vault,
      }) as { provider?: string };
      expect(resolvedModel.provider).toBe("openai.chat");

      vault.create({
        name: "Claude Main",
        serviceType: "llm",
        authType: "api_key",
        provider: "anthropic",
        payload: { key: "sk-ant-test-1234" },
        metadata: { apiProtocol: "anthropic" },
      });
      const resolvedAnthropic = resolveLanguageModel({
        agent: {
          id: "analyst",
          name: "Analyst",
          role: "specialist",
          credentialId: "Claude Main",
          model: "claude-sonnet-4-5",
          strategy: "react",
          temperature: 0.3,
          maxSteps: 30,
          toolTimeoutSec: 60,
          allowWrites: false,
          approvalMode: "auto",
          mcpServers: [],
          toolGroups: [],
          toolDiscoveryMode: "direct",
          skills: [],
          kbs: [],
          sshHosts: [],
          dataSources: [],
          systemPrompt: "",
          sourcePath: "",
        },
        vault,
      }) as { provider?: string };
      expect(resolvedAnthropic.provider).toBe("anthropic.messages");

      // 3. Session history persistence query
      const ses = kernel.createSession({ userId: user.userId });
      kernel.store.appendRunEvent(
        kernel.store.createRun({
          taskId: kernel.store.createTask({ sessionId: ses.id, title: "Hi", goal: "Hello" }).id,
          executorKind: "builtin",
          agentId: "supervisor",
        }).id,
        1,
        "text.message",
        { role: "assistant", text: "Persisted reply" },
      );

      const sessionsRes = await fetch(`${url}/api/sessions`, { headers });
      expect(sessionsRes.status).toBe(200);
      const eventsRes = await fetch(`${url}/api/sessions/${ses.id}/events`, { headers });
      expect(eventsRes.status).toBe(200);
      const { events } = (await eventsRes.json()) as { events: Array<{ eventType: string }> };
      expect(events.some((e) => e.eventType === "text.message")).toBe(true);

      // 4. Workspace file-first save API requires credentialId + model, writes agents/<id>.md
      const invalidAgentRes = await fetch(`${url}/api/workspace/agents/coder`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          name: "Coder Agent",
          strategy: "react",
          systemPrompt: "Write clean TypeScript.",
        }),
      });
      expect(invalidAgentRes.status).toBe(400);

      const saveAgentRes = await fetch(`${url}/api/workspace/agents/coder`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          name: "Coder Agent",
          credentialId: "OpenAI Main",
          model: "gpt-4o",
          strategy: "react",
          systemPrompt: "Write clean TypeScript.",
        }),
      });
      expect(saveAgentRes.status).toBe(200);
      expect(workspace.getSnapshot().agents.get("coder")?.name).toBe("Coder Agent");
    } finally {
      await gw.close();
      await kernel.shutdown();
      workspace.stop();
    }
  });
});
