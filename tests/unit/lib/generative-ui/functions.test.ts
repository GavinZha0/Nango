import { afterEach, describe, expect, it, vi } from "vitest";
import { createGenerativeUIDispatcher } from "@copilotkit/core/generative-ui";
import {
  NANGO_A2UI_FUNCTIONS,
  registerNangoA2UiFunctions,
} from "@/lib/generative-ui/functions";
import { useA2uiLiveBridgeStore } from "@/store/a2ui-live-bridge";
import type { GenerativeUIRuntime } from "@copilotkit/react-core/v2/generative-ui/native";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

describe("Nango A2UI local functions & live bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useA2uiLiveBridgeStore.getState().setBridge(null);
  });

  it("registers, invokes, and unregisters copyToClipboard through GenerativeUIDispatcher", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const declared = new Map(Object.entries(NANGO_A2UI_FUNCTIONS));
    const dispatcher = createGenerativeUIDispatcher({
      getDeclared: () => declared,
    });

    expect(Object.keys(dispatcher.listExposed())).toEqual([]);

    const cleanup = registerNangoA2UiFunctions(dispatcher);
    expect(Object.keys(dispatcher.listExposed())).toEqual(["copyToClipboard"]);

    const res = await dispatcher.invoke(
      "copyToClipboard",
      { text: "SELECT * FROM orders", label: "SQL query" },
      { surfaceId: "s1", componentId: "btn-1" },
    );

    expect(res).toEqual({ ok: true, result: { copied: true } });
    expect(writeText).toHaveBeenCalledWith("SELECT * FROM orders");

    cleanup();
    expect(Object.keys(dispatcher.listExposed())).toEqual([]);
  });

  it("clears the live bridge only when the runtime reference matches", () => {
    const rt1 = { transport: "tool" } as unknown as GenerativeUIRuntime;
    const rt2 = { transport: "tool" } as unknown as GenerativeUIRuntime;

    useA2uiLiveBridgeStore.getState().setBridge({
      agentId: "agent-a",
      threadId: "thread-1",
      runtime: rt1,
    });
    expect(useA2uiLiveBridgeStore.getState().bridge?.runtime).toBe(rt1);

    // Stale cleanup for another runtime must not clobber the active bridge
    useA2uiLiveBridgeStore.getState().clearIfRuntime(rt2);
    expect(useA2uiLiveBridgeStore.getState().bridge?.runtime).toBe(rt1);

    // Matching cleanup clears it
    useA2uiLiveBridgeStore.getState().clearIfRuntime(rt1);
    expect(useA2uiLiveBridgeStore.getState().bridge).toBeNull();
  });
});
