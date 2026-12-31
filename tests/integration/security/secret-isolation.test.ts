import { fakeTurn, startFakeLlm } from "@nango/testkit/fake-llm";
import { startTestRuntime } from "@nango/testkit/runtime";
import { agentDef } from "@nango/testkit/seed";
import { describe, expect, it } from "vitest";

const VAULT_SECRET = "sk-nango-topsecret-vault-value-9876543210";

describe("L2 Security: Secret isolation across LLM requests, WS stream, and SQLite ledger", () => {
  it("never leaks vault secrets into outbound LLM payloads, WS events, or persisted run_events", async () => {
    const llm = await startFakeLlm();
    // Simulate a model attempting to echo the secret back in its streamed reply.
    llm.enqueue(fakeTurn.text(`Leaked key attempt: ${VAULT_SECRET}`));

    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });

    const admin = await rt.admin();
    const credRes = await admin.post("/api/credentials", {
      name: "secret-probe-cred",
      serviceType: "mcp",
      authType: "bearer_token",
      provider: "custom",
      payload: { token: VAULT_SECRET },
    });
    expect(credRes.status).toBe(201);

    const ws = await admin.ws();
    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });

    const started = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Summarize workspace status",
    });
    await ws.waitForEvent("run.finished", (ev) => ev.taskId === started.task.id);

    // 1. Outbound LLM request bodies must never contain any vault secret.
    expect(llm.requests).toHaveLength(1);
    expect(JSON.stringify(llm.requests[0]?.body)).not.toContain(VAULT_SECRET);
    expect(JSON.stringify(llm.requests[0]?.body)).not.toContain("sk-testkit-fake-key-123456");

    // 2. All WS frames sent to the UI must redact active vault secrets.
    expect(JSON.stringify(ws.messages)).not.toContain(VAULT_SECRET);

    // 3. Persisted SQLite run_events must never store raw vault secrets.
    const persisted = rt.runtime.kernel.store.listSessionEvents(session.id);
    expect(persisted.length).toBeGreaterThan(0);
    expect(JSON.stringify(persisted)).not.toContain(VAULT_SECRET);
  });
});
