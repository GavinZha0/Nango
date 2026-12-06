import { describe, it, expect } from "vitest";
import {
  HITL_CANCELLED,
  HitlPendingRegistry,
} from "@/lib/copilot/hitl-registry";

describe("HitlPendingRegistry", () => {
  it("resolves concurrent calls by toolCallId even when answered out of order", async () => {
    const registry = new HitlPendingRegistry();

    const p1 = registry.register("call-1");
    const p2 = registry.register("call-2");
    expect(registry.size).toBe(2);

    // Answer the second card first — must NOT leak into call-1.
    expect(registry.respond("call-2", { choice: "B" })).toBe(true);
    expect(registry.respond("call-1", { choice: "A" })).toBe(true);
    expect(registry.size).toBe(0);

    await expect(p1).resolves.toEqual({ choice: "A" });
    await expect(p2).resolves.toEqual({ choice: "B" });
  });

  it("returns false for unknown or already-answered toolCallIds", () => {
    const registry = new HitlPendingRegistry();
    expect(registry.respond("missing", "x")).toBe(false);

    void registry.register("call-1");
    expect(registry.respond("call-1", "ok")).toBe(true);
    expect(registry.respond("call-1", "duplicate")).toBe(false);
  });

  it("cancels immediately when AbortSignal is already aborted", async () => {
    const registry = new HitlPendingRegistry();
    const controller = new AbortController();
    controller.abort();

    const result = await registry.register("call-aborted", controller.signal);
    expect(result).toBe(HITL_CANCELLED);
    expect(registry.size).toBe(0);
  });

  it("cancels a pending prompt when AbortSignal fires (Stop button)", async () => {
    const registry = new HitlPendingRegistry();
    const controller = new AbortController();

    const p = registry.register("call-stop", controller.signal);
    expect(registry.size).toBe(1);

    controller.abort();
    await expect(p).resolves.toBe(HITL_CANCELLED);
    expect(registry.size).toBe(0);
    expect(registry.respond("call-stop", "late")).toBe(false);
  });

  it("cancels all pending prompts on cancelAll (unmount cleanup)", async () => {
    const registry = new HitlPendingRegistry();
    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = registry.register("call-1", c1.signal);
    const p2 = registry.register("call-2", c2.signal);

    registry.cancelAll();
    expect(registry.size).toBe(0);
    await expect(p1).resolves.toBe(HITL_CANCELLED);
    await expect(p2).resolves.toBe(HITL_CANCELLED);
  });

  it("cancels the previous entry if a duplicate toolCallId is registered", async () => {
    const registry = new HitlPendingRegistry();

    const stale = registry.register("dup-id");
    const fresh = registry.register("dup-id");

    await expect(stale).resolves.toBe(HITL_CANCELLED);
    expect(registry.size).toBe(1);

    expect(registry.respond("dup-id", "fresh-answer")).toBe(true);
    await expect(fresh).resolves.toBe("fresh-answer");
  });
});
