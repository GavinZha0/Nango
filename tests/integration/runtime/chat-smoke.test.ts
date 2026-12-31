import { fakeTurn, startFakeLlm } from "@nango/testkit/fake-llm";
import { startTestRuntime } from "@nango/testkit/runtime";
import { agentDef } from "@nango/testkit/seed";
import { describe, expect, it } from "vitest";

describe("Runtime black-box chat over WS with fake-llm-server", () => {
  it("streams text reply and records outbound LLM request", async () => {
    const llm = await startFakeLlm();
    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });

    const admin = await rt.admin();
    const ws = await admin.ws();

    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });

    const started = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Ping from L2 pilot",
    });

    const finished = await ws.waitForEvent("run.finished", (ev) => ev.taskId === started.task.id);
    expect(finished.taskId).toBe(started.task.id);
    if (finished.type === "run.finished") {
      expect(finished.payload.status).toBe("completed");
    }

    const assistantMsg = ws.messages.find(
      (m) =>
        m.type === "event" &&
        m.event.type === "text.message" &&
        m.event.payload.role === "assistant",
    );
    expect(assistantMsg).toBeDefined();
    expect((assistantMsg as { event: { payload: { text: string } } }).event.payload.text).toContain(
      "Echo: Ping from L2 pilot",
    );

    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.body.model).toBe("fake-model");
  });

  it("handles streaming tool calls through @ai-sdk/openai-compatible", async () => {
    const llm = await startFakeLlm();
    llm.enqueue(fakeTurn.toolCall("get_current_time", {}), fakeTurn.text("Time checked."));

    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });

    const admin = await rt.admin();
    const ws = await admin.ws();

    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });

    const started = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "What time is it?",
    });

    const finished = await ws.waitForEvent("run.finished", (ev) => ev.taskId === started.task.id);
    if (finished.type === "run.finished") {
      expect(finished.payload.status).toBe("completed");
    }

    expect(llm.requests).toHaveLength(2);
    const toolCallEvent = ws.messages.find(
      (m) => m.type === "event" && m.event.type === "tool.call",
    );
    expect(toolCallEvent).toBeDefined();

    const finalAssistant = [...ws.messages]
      .reverse()
      .find(
        (m) =>
          m.type === "event" &&
          m.event.type === "text.message" &&
          m.event.payload.role === "assistant",
      );
    expect(
      (finalAssistant as { event: { payload: { text: string } } }).event.payload.text,
    ).toContain("Time checked.");
  });
});
