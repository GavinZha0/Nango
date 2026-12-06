import { describe, it, expect } from "vitest";
import type { Message } from "@ag-ui/client";
import { filterBackendMessages } from "@/lib/copilot/message-filter";

const CTX = { agentId: "backend-agent-1" };

describe("filterBackendMessages", () => {
  it("trims historical turns and keeps only the latest user message onward", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "first question" },
      { id: "a1", role: "assistant", content: "first answer" },
      { id: "u2", role: "user", content: "second question" },
    ];

    expect(filterBackendMessages(messages, CTX)).toEqual([
      { id: "u2", role: "user", content: "second question" },
    ]);
  });

  it("preserves trailing assistant and tool messages after the latest user message", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "old turn" },
      { id: "a1", role: "assistant", content: "old reply" },
      { id: "u2", role: "user", content: "current turn" },
      { id: "a2", role: "assistant", content: "calling tool" },
      { id: "t1", role: "tool", toolCallId: "tc-1", content: "{\"ok\":true}" },
    ];

    expect(filterBackendMessages(messages, CTX)).toEqual(messages.slice(2));
  });

  it("returns the original array untouched when the latest user message is already first", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "only turn" },
    ];

    expect(filterBackendMessages(messages, CTX)).toBe(messages);
  });

  it("returns the original array untouched when there are no user messages or empty list", () => {
    const empty: Message[] = [];
    expect(filterBackendMessages(empty, CTX)).toBe(empty);

    const noUser: Message[] = [
      { id: "a1", role: "assistant", content: "greeting" },
    ];
    expect(filterBackendMessages(noUser, CTX)).toBe(noUser);
  });
});
