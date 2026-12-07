"use client";

/**
 * Lightweight bridge exposing the active right-panel `GenerativeUIRuntime`
 * to `/outcomes` (`A2uiBlockRenderer`) without hoisting `<CopilotKitProvider>`
 * above the workspace layout.
 */

import { create } from "zustand";
import type { GenerativeUIRuntime } from "@copilotkit/react-core/v2/generative-ui/native";

export interface A2UiLiveBridge {
  agentId: string;
  threadId: string | null;
  runtime: GenerativeUIRuntime;
}

interface A2UiLiveBridgeState {
  bridge: A2UiLiveBridge | null;
  setBridge: (bridge: A2UiLiveBridge | null) => void;
  clearIfRuntime: (runtime: GenerativeUIRuntime) => void;
}

export const useA2uiLiveBridgeStore = create<A2UiLiveBridgeState>((set) => ({
  bridge: null,
  setBridge: (bridge) => set({ bridge }),
  clearIfRuntime: (runtime) =>
    set((state) => (state.bridge?.runtime === runtime ? { bridge: null } : state)),
}));
