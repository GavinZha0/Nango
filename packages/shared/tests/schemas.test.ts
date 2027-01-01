import { describe, expect, it } from "vitest";
import {
  AgentDefinitionSchema,
  CreateCredentialRequestSchema,
  MessageAttachmentSchema,
  ScheduleConfigSchema,
  WsClientMessageSchema,
} from "../src/index.js";

describe("Shared Zod contracts", () => {
  it("validates WS client RPC frames and rejects malformed attachments or unknown message types", () => {
    const valid = WsClientMessageSchema.safeParse({
      type: "run.start",
      sessionId: "ses_1",
      goal: "Check status",
      attachments: [
        {
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 1024,
          blobPath: "2026-12/" + "a".repeat(64),
        },
      ],
    });
    expect(valid.success).toBe(true);

    // Path traversal in blobPath must be rejected by strict regex
    const traversal = MessageAttachmentSchema.safeParse({
      name: "evil.png",
      mimeType: "image/png",
      sizeBytes: 10,
      blobPath: "../../nango.db",
    });
    expect(traversal.success).toBe(false);

    expect(WsClientMessageSchema.safeParse({ type: "unknown.op" }).success).toBe(false);
    expect(
      WsClientMessageSchema.safeParse({ type: "steering.send", sessionId: "s1", text: "" }).success,
    ).toBe(false);
  });

  it("validates credential requests and strips server-only keyPreview metadata", () => {
    const parsed = CreateCredentialRequestSchema.parse({
      name: "  My OpenAI  ",
      serviceType: "llm",
      provider: "openai",
      payload: { apiKey: "sk-123" },
      metadata: {
        baseUrl: "https://api.openai.com/v1",
        keyPreview: "sk-spoofed",
      } as Record<string, unknown>,
    });
    expect(parsed.name).toBe("My OpenAI");
    expect(parsed.authType).toBe("api_key");
    expect("keyPreview" in (parsed.metadata ?? {})).toBe(false);

    expect(
      CreateCredentialRequestSchema.safeParse({
        name: "   ",
        serviceType: "llm",
        provider: "openai",
      }).success,
    ).toBe(false);
  });

  it("validates AgentDefinition and ScheduleConfig defaults and boundaries", () => {
    const agent = AgentDefinitionSchema.parse({
      id: "analyst",
      name: "Data Analyst",
      systemPrompt: "Analyze data.",
      sourcePath: "agents/analyst.md",
    });
    expect(agent.strategy).toBe("react");
    expect(agent.approvalMode).toBe("auto");
    expect(agent.allowWrites).toBe(false);

    const schedule = ScheduleConfigSchema.parse({
      id: "daily-check",
      name: "Daily Check",
      targetType: "agent",
      targetId: "analyst",
      goal: "Run daily report",
      startAt: "2026-12-31T09:00:00.000Z",
      intervalValue: 1,
      intervalUnit: "day",
    });
    expect(schedule.enabled).toBe(true);
    expect(schedule.timezone).toBe("UTC");
  });
});
