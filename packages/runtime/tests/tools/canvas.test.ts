import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import type { CanonicalEvent, CapabilityGrant, ToolExecContext, ToolOutcome } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasToolProvider, applyHtmlEdits } from "../../src/tools/canvas.js";

const tempDirs: string[] = [];

function createTestKernel() {
  const dir = mkdtempSync(join(tmpdir(), "nango-canvas-test-"));
  tempDirs.push(dir);
  const kernel = new NangoKernel({ dataDir: dir });
  const session = kernel.createSession({ userId: "u_alice", activeAgentId: "general" });
  const task = kernel.store.createTask({
    sessionId: session.id,
    agentId: "general",
    executorKind: "builtin",
    strategy: "react",
    title: "Canvas test",
    goal: "Render canvas deliverables",
  });
  const run = kernel.store.createRun({
    taskId: task.id,
    executorKind: "builtin",
    agentId: "general",
  });
  const ctx: ToolExecContext = {
    sessionId: session.id,
    userId: "u_alice",
    taskId: task.id,
    runId: run.id,
    agentId: "general",
    workingDir: null,
    unattended: false,
    signal: new AbortController().signal,
  };
  return { kernel, session, task, run, ctx };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CanvasToolProvider", () => {
  it("creates, replaces, appends multi-block items, and hydrates from kernel history", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const emitted: CanonicalEvent[] = [];
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: (ev) => emitted.push(ev),
    });

    const caps: CapabilityGrant = { agentId: "general", allowWrites: false };
    const tools = await provider.listTools(caps);
    expect(tools.map((t) => t.name)).toEqual([
      "render_markdown",
      "render_code",
      "render_html",
      "edit_html",
      "render_report",
    ]);

    const r1 = (await provider.invoke(
      "render_report",
      {
        title: "Q3 Summary",
        blocks: [
          { kind: "markdown", markdown: "# Overview\nAll good." },
          {
            kind: "code",
            language: "sql",
            code: "SELECT count(*) FROM orders;",
            filename: "q.sql",
          },
          {
            kind: "card_list",
            cards: [{ sourceKind: "kb", title: "Runbook", snippet: "Check replication lag." }],
          },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error("unexpected");
    const itemId = (r1.data as { itemId: string }).itemId;
    expect((r1.data as { revision: number }).revision).toBe(1);
    expect((r1.data as { blockCount: number }).blockCount).toBe(3);

    // Append another markdown block to the same card
    const r2 = (await provider.invoke(
      "render_markdown",
      {
        itemId,
        title: "Q3 Summary (Updated)",
        mode: "append",
        markdown: "## Appendix\nExtra notes.",
      },
      ctx,
    )) as ToolOutcome;
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error("unexpected");
    expect((r2.data as { revision: number }).revision).toBe(2);
    expect((r2.data as { blockCount: number }).blockCount).toBe(4);

    // Hydrate latest state from kernel store
    const items = kernel.store.history.listSessionCanvasItems(session.id);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe(itemId);
    expect(items[0]?.revision).toBe(2);
    expect(items[0]?.blocks).toHaveLength(4);
    expect(items[0]?.blocks.map((b) => b.kind)).toEqual([
      "markdown",
      "code",
      "card_list",
      "markdown",
    ]);

    // Specific historical revision remains readable for future Artifact saves
    const rev1 = kernel.store.history.getSessionCanvasItem(session.id, itemId, 1);
    expect(rev1?.revision).toBe(1);
    expect(rev1?.blocks).toHaveLength(3);
    expect(emitted).toHaveLength(2);
    expect(emitted[0]?.type).toBe("canvas.upsert");
    await kernel.shutdown();
  });

  it("patches HTML incrementally via edit_html and rejects non-unique or missing matches", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: () => {},
    });

    const created = (await provider.invoke(
      "render_html",
      {
        title: "Demo Page",
        html: "<h1>Hello</h1><p>Alpha</p><p>Alpha</p>",
      },
      ctx,
    )) as ToolOutcome;
    expect(created.ok).toBe(true);
    const itemId = (created as { ok: true; data: { itemId: string } }).data.itemId;

    // Ambiguous match fails cleanly without mutating item
    const dupErr = (await provider.invoke(
      "edit_html",
      { itemId, edits: [{ find: "Alpha", replace: "Beta" }] },
      ctx,
    )) as ToolOutcome;
    expect(dupErr.ok).toBe(false);
    if (!dupErr.ok) expect(dupErr.error.code).toBe("INVALID_ARGUMENT");

    // Exact unique match succeeds and increments revision
    const patched = (await provider.invoke(
      "edit_html",
      { itemId, edits: [{ find: "<h1>Hello</h1>", replace: "<h1>Updated</h1>" }] },
      ctx,
    )) as ToolOutcome;
    expect(patched.ok).toBe(true);

    const hydrated = kernel.store.history.getSessionCanvasItem(session.id, itemId);
    expect(hydrated?.revision).toBe(2);
    expect((hydrated?.blocks[0]?.payload as { html?: string } | undefined)?.html).toBe(
      "<h1>Updated</h1><p>Alpha</p><p>Alpha</p>",
    );
    await kernel.shutdown();
  });

  it("externalizes > 8 KB blocks via BlobStore and enforces user ownership on blob refs", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const emitted: CanonicalEvent[] = [];
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: (ev) => emitted.push(ev),
    });

    const bigHtml = `<div>${"x".repeat(12_000)}</div>`;
    const res = (await provider.invoke(
      "render_html",
      { title: "Large Page", html: bigHtml },
      ctx,
    )) as ToolOutcome;
    expect(res.ok).toBe(true);

    const ev = emitted[0];
    expect(ev?.type).toBe("canvas.upsert");
    if (ev?.type === "canvas.upsert") {
      expect(ev.payload.blocks).toBeUndefined();
      expect(ev.payload.blobRef?.path).toBeTruthy();
      expect(kernel.store.history.hasUserBlobRef("u_alice", ev.payload.blobRef!.path)).toBe(true);
      expect(kernel.store.history.hasUserBlobRef("u_bob", ev.payload.blobRef!.path)).toBe(false);
    }

    const items = kernel.store.history.listSessionCanvasItems(session.id);
    expect(items).toHaveLength(1);
    expect((items[0]?.blocks[0]?.payload as { html?: string } | undefined)?.html).toBe(bigHtml);
    await kernel.shutdown();
  });

  it("applyHtmlEdits validates sequential single-match replacements", () => {
    const ok = applyHtmlEdits("<a/><b/>", [
      { find: "<a/>", replace: "<c/>" },
      { find: "<c/><b/>", replace: "<done/>" },
    ]);
    expect(ok).toEqual({ ok: true, html: "<done/>" });

    const missing = applyHtmlEdits("<a/>", [{ find: "<z/>", replace: "" }]);
    expect(missing.ok).toBe(false);
  });
});
