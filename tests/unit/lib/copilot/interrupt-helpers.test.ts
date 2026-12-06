import { describe, expect, it } from "vitest";
import {
  buildConfirmPayload,
  extractActiveInterruptOutcome,
  extractInterruptResumeTask,
  isInterruptExpiredAt,
  normalizeInterruptItems,
} from "@/lib/copilot/interrupt-helpers";

describe("normalizeInterruptItems (standard AG-UI interrupts)", () => {
  it("maps boolean schema and approval reasons to confirm mode", () => {
    const items = normalizeInterruptItems({
      interrupts: [
        {
          id: "int-1",
          reason: "human_approval",
          message: "Deploy to production?",
        },
        {
          id: "int-2",
          reason: "custom_gate",
          responseSchema: {
            type: "object",
            properties: { approved: { type: "boolean" } },
          },
        },
      ],
    });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "int-1",
      kind: "standard",
      title: "Human Approval",
      message: "Deploy to production?",
      mode: "confirm",
      confirmPayloadStyle: "boolean",
      isExpired: false,
    });
    expect(buildConfirmPayload(true, items[0]!.confirmPayloadStyle)).toBe(true);

    expect(items[1]).toMatchObject({
      id: "int-2",
      mode: "confirm",
      confirmPayloadStyle: "approved-object",
    });
    expect(buildConfirmPayload(false, items[1]!.confirmPayloadStyle)).toEqual({ approved: false });
  });

  it("maps enum responseSchema to select mode and object schema to json mode", () => {
    const items = normalizeInterruptItems({
      interrupts: [
        {
          id: "int-select",
          reason: "pick_env",
          message: "Choose target environment",
          responseSchema: { type: "string", enum: ["staging", "prod"] },
        },
        {
          id: "int-json",
          reason: "input_required",
          message: "Provide release parameters",
          responseSchema: {
            type: "object",
            properties: {
              tag: { type: "string", default: "v1.0.0" },
              dryRun: { type: "boolean" },
            },
          },
        },
      ],
    });

    expect(items[0]).toMatchObject({
      id: "int-select",
      mode: "select",
      options: ["staging", "prod"],
    });
    expect(items[1]).toMatchObject({
      id: "int-json",
      mode: "json",
    });
    expect(JSON.parse(items[1]!.jsonTemplate!)).toEqual({ tag: "v1.0.0", dryRun: false });
  });

  it("marks expired interrupts using expiresAt", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const items = normalizeInterruptItems(
      {
        interrupts: [
          {
            id: "int-past",
            reason: "human_approval",
            expiresAt: "2026-12-06T11:59:00Z",
          },
          {
            id: "int-future",
            reason: "human_approval",
            expiresAt: "2026-12-06T12:05:00Z",
          },
        ],
      },
      now,
    );

    expect(items[0]!.isExpired).toBe(true);
    expect(items[1]!.isExpired).toBe(false);
    expect(isInterruptExpiredAt("not-a-date", now)).toBe(false);
  });
});

describe("normalizeInterruptItems (legacy LangGraph on_interrupt)", () => {
  it("handles plain string prompts", () => {
    const items = normalizeInterruptItems({
      event: { name: "on_interrupt", value: "Enter the customer email address" },
    });

    expect(items).toEqual([
      {
        id: "legacy-interrupt",
        kind: "legacy",
        title: "Action Required",
        message: "Enter the customer email address",
        mode: "text",
        isExpired: false,
      },
    ]);
  });

  it("extracts question, options, and remaining details from object payloads", () => {
    const items = normalizeInterruptItems({
      event: {
        name: "on_interrupt",
        value: {
          title: "SQL Review",
          question: "Which warehouse should run this query?",
          options: ["analytics", "reporting"],
          estimatedRows: 4200,
        },
      },
    });

    expect(items[0]).toMatchObject({
      kind: "legacy",
      title: "SQL Review",
      message: "Which warehouse should run this query?",
      mode: "select",
      options: ["analytics", "reporting"],
      details: { estimatedRows: 4200 },
    });
  });
});

describe("extractInterruptResumeTask", () => {
  it("recognizes standard resume arrays", () => {
    expect(
      extractInterruptResumeTask({
        resume: [{ interruptId: "int-1", status: "resolved", payload: { approved: true } }],
      }),
    ).toBe('[Interrupt resume] resolved {"approved":true}');
  });

  it("recognizes legacy forwardedProps.command.resume", () => {
    expect(
      extractInterruptResumeTask({
        forwardedProps: { command: { resume: "approved" } },
      }),
    ).toBe("[Interrupt resume] approved");
  });

  it("returns null for normal chat requests", () => {
    expect(extractInterruptResumeTask({ forwardedProps: { user_id: "u1" } })).toBeNull();
    expect(extractInterruptResumeTask({ resume: [] })).toBeNull();
  });
});

describe("extractActiveInterruptOutcome", () => {
  it("returns non-expired standard interrupt outcomes and filters expired items", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const outcome = extractActiveInterruptOutcome(
      {
        type: "interrupt",
        interrupts: [
          { id: "expired", reason: "approval", expiresAt: "2026-12-06T11:00:00Z" },
          { id: "active", reason: "approval", message: "Continue?", expiresAt: "2026-12-06T13:00:00Z" },
        ],
      },
      now,
    );

    expect(outcome).toEqual({
      type: "interrupt",
      interrupts: [
        { id: "active", reason: "approval", message: "Continue?", expiresAt: "2026-12-06T13:00:00Z" },
      ],
    });
  });

  it("returns undefined for non-interrupt outcomes or fully expired batches", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    expect(extractActiveInterruptOutcome({ type: "success" }, now)).toBeUndefined();
    expect(
      extractActiveInterruptOutcome(
        {
          type: "interrupt",
          interrupts: [{ id: "expired", reason: "approval", expiresAt: "2026-12-06T11:00:00Z" }],
        },
        now,
      ),
    ).toBeUndefined();
  });
});
