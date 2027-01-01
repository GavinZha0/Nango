import { beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeDraft, useCoeditingStore } from "../src/store/coediting";

describe("UI coediting store & Shared State security", () => {
  beforeEach(() => {
    useCoeditingStore.setState({
      editors: [],
      activeEditor: null,
      workspaceContext: null,
    });
  });

  it("redacts sensitive draft keys while preserving non-sensitive fields", () => {
    const clean = sanitizeDraft({
      name: "My Agent",
      apiKey: "sk-secret",
      dbPassword: "pw",
      authToken: "tok",
      privateKey: "-----BEGIN-----",
      clientSecret: "sec",
      model: "gpt-4o",
    });
    expect(clean).toEqual({
      name: "My Agent",
      apiKey: "[REDACTED]",
      dbPassword: "[REDACTED]",
      authToken: "[REDACTED]",
      privateKey: "[REDACTED]",
      clientSecret: "[REDACTED]",
      model: "gpt-4o",
    });
  });

  it("manages Editor Registration Stack fallback and clears workspaceContext when empty", () => {
    const parent = {
      instanceId: "ed_parent",
      resourceType: "agent" as const,
      resourceId: "supervisor",
      applyDraft: vi.fn(() => ["name"]),
      discardDraft: vi.fn(),
    };
    const child = {
      instanceId: "ed_child",
      resourceType: "skill" as const,
      resourceId: "ops-diag",
      applyDraft: vi.fn(() => ["body"]),
      discardDraft: vi.fn(),
    };

    const store = useCoeditingStore.getState();
    store.registerEditor(parent);
    store.setWorkspaceContext({ view: "agents", resourceId: "supervisor" });
    store.registerEditor(child);
    expect(useCoeditingStore.getState().activeEditor?.instanceId).toBe("ed_child");

    // Closing child restores parent as activeEditor
    useCoeditingStore.getState().unregisterEditor("ed_child");
    expect(useCoeditingStore.getState().activeEditor?.instanceId).toBe("ed_parent");
    expect(useCoeditingStore.getState().workspaceContext).not.toBeNull();

    // Closing last editor clears workspaceContext
    useCoeditingStore.getState().unregisterEditor("ed_parent");
    expect(useCoeditingStore.getState().activeEditor).toBeNull();
    expect(useCoeditingStore.getState().workspaceContext).toBeNull();
  });

  it("dispatches propose_page_edit and discard_page_edit and enforces read-only & type guards", async () => {
    const applyDraft = vi.fn(() => ["systemPrompt"]);
    const discardDraft = vi.fn();

    await expect(
      useCoeditingStore.getState().handleClientTool("propose_page_edit", { draftData: {} }),
    ).rejects.toThrow(/No active editor/);

    useCoeditingStore.getState().registerEditor({
      instanceId: "ed_1",
      resourceType: "agent",
      resourceId: "analyst",
      applyDraft,
      discardDraft,
    });

    // Resource type mismatch is rejected
    await expect(
      useCoeditingStore
        .getState()
        .handleClientTool("propose_page_edit", { resourceType: "skill", draftData: {} }),
    ).rejects.toThrow(/Active editor is 'agent'/);

    const proposed = await useCoeditingStore.getState().handleClientTool("propose_page_edit", {
      resourceType: "agent",
      draftData: { systemPrompt: "Updated" },
    });
    expect(proposed).toEqual({ appliedFields: ["systemPrompt"], highlightSave: true });
    expect(applyDraft).toHaveBeenCalledWith({ systemPrompt: "Updated" });

    const discarded = await useCoeditingStore
      .getState()
      .handleClientTool("discard_page_edit", { resourceType: "agent" });
    expect(discarded).toEqual({ discarded: true });
    expect(discardDraft).toHaveBeenCalledTimes(1);

    // Read-only editor blocks edits
    useCoeditingStore.getState().registerEditor({
      instanceId: "ed_ro",
      resourceType: "kb",
      resourceId: "docs",
      isReadOnly: true,
      applyDraft: vi.fn(() => []),
      discardDraft: vi.fn(),
    });
    await expect(
      useCoeditingStore.getState().handleClientTool("propose_page_edit", { draftData: {} }),
    ).rejects.toThrow(/read-only/);
  });
});
