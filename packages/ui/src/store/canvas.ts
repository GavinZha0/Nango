// Session-scoped Canvas state: hydrated from session history and updated live via canvas.upsert.
import type {
  CanvasBlock,
  CanvasItem,
  CanvasUpsertPayload,
  SavedCanvasArtifactRef,
} from "@nango/shared";
import { create } from "zustand";
import { api } from "../lib/api";
import { useWorkbenchStore } from "./workbench";

interface CanvasState {
  sessionId: string | null;
  items: CanvasItem[];
  savedByItemId: Record<string, SavedCanvasArtifactRef>;
  focusedId: string | null;
  maximizedId: string | null;

  hydrate: (
    sessionId: string,
    items: CanvasItem[],
    savedByItemId?: Record<string, SavedCanvasArtifactRef>,
  ) => void;
  markSaved: (itemId: string, ref: SavedCanvasArtifactRef) => void;
  clear: () => void;
  applyUpsertEvent: (sessionId: string, payload: CanvasUpsertPayload, timestamp: string) => void;
  focusItem: (itemId: string) => void;
  clearFocus: () => void;
  setMaximized: (itemId: string | null) => void;
}

export const useCanvasStore = create<CanvasState>((set, get) => ({
  sessionId: null,
  items: [],
  savedByItemId: {},
  focusedId: null,
  maximizedId: null,

  hydrate: (sessionId, items, savedByItemId = {}) => {
    set({
      sessionId,
      items,
      savedByItemId,
      focusedId: null,
      maximizedId: null,
    });
    if (items.length === 0) {
      const wb = useWorkbenchStore.getState();
      if (wb.activeSection === "canvas") wb.navigate("/");
    }
  },

  markSaved: (itemId, ref) =>
    set((state) => ({
      savedByItemId: { ...state.savedByItemId, [itemId]: ref },
    })),

  clear: () => {
    set({
      sessionId: null,
      items: [],
      savedByItemId: {},
      focusedId: null,
      maximizedId: null,
    });
    const wb = useWorkbenchStore.getState();
    if (wb.activeSection === "canvas") wb.navigate("/");
  },

  applyUpsertEvent: (sessionId, payload, timestamp) => {
    const prev = get();
    const sameSession = prev.sessionId === sessionId;
    const baseItems = sameSession ? prev.items : [];
    const wasEmpty = baseItems.length === 0;
    const existingIdx = baseItems.findIndex((it) => it.id === payload.itemId);
    const existing = existingIdx >= 0 ? baseItems[existingIdx] : undefined;

    const nextItem: CanvasItem = {
      id: payload.itemId,
      title: payload.title,
      revision: payload.revision,
      blocks: Array.isArray(payload.blocks) ? payload.blocks : (existing?.blocks ?? []),
      ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      provenance: payload.provenance,
    };

    const nextItems =
      existingIdx >= 0
        ? baseItems.map((it, idx) => (idx === existingIdx ? nextItem : it))
        : [...baseItems, nextItem];

    set({
      sessionId,
      items: nextItems,
      focusedId: payload.itemId,
    });

    if (wasEmpty) {
      const wb = useWorkbenchStore.getState();
      if (wb.activeSection !== "canvas") {
        wb.setSection("canvas");
      }
    }

    // Dereference externalized > 8 KB blocks from BlobStore on demand.
    if (!Array.isArray(payload.blocks) && payload.blobRef?.path) {
      const targetRev = payload.revision;
      const targetId = payload.itemId;
      void api
        .getBlobText(payload.blobRef.path)
        .then(({ content }) => {
          const parsed = JSON.parse(content) as unknown;
          if (!Array.isArray(parsed)) return;
          set((state) => {
            if (state.sessionId !== sessionId) return state;
            return {
              items: state.items.map((it) =>
                it.id === targetId && it.revision === targetRev
                  ? { ...it, blocks: parsed as CanvasBlock[] }
                  : it,
              ),
            };
          });
        })
        .catch(() => {});
    }
  },

  focusItem: (itemId) => {
    const state = get();
    set({
      focusedId: itemId,
      ...(state.maximizedId !== null ? { maximizedId: itemId } : {}),
    });
    const wb = useWorkbenchStore.getState();
    if (wb.activeSection !== "canvas") {
      wb.setSection("canvas");
    }
  },

  clearFocus: () => set({ focusedId: null }),

  setMaximized: (itemId) => set({ maximizedId: itemId }),
}));
