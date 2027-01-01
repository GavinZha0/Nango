import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParquetSlotCache } from "@nango/domain-datasource";
import { NangoKernel } from "@nango/kernel";
import {
  A2UI_CANVAS_DISPLAY_SET,
  A2UI_CHAT_FORM_SET,
  applySlideEdit,
  validateA2uiMessages,
  type A2uiBlockPayload,
  type CanonicalEvent,
  type CapabilityGrant,
  type ChartBlockPayload,
  type ImageBlockPayload,
  type McpAppBlockPayload,
  type SlidesBlockPayload,
  type TableBlockPayload,
  type ToolExecContext,
  type ToolOutcome,
} from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxOriginServer } from "../../src/gateway/sandbox-origin.js";
import {
  CanvasToolProvider,
  applyHtmlEdits,
  validateEChartsOption,
} from "../../src/tools/canvas.js";
import { SandboxOutputRegistry } from "../../src/tools/sandbox-outputs.js";
import { WorkspaceManager } from "../../src/workspace/watcher.js";
import { saveAgentFile } from "../../src/workspace/writer.js";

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
      "render_table",
      "render_image",
      "render_chart",
      "render_report",
    ]);

    const htmlTools = await provider.listTools({
      agentId: "a1",
      allowWrites: false,
      html: true,
    });
    expect(htmlTools.map((t) => t.name)).toContain("render_html");
    expect(htmlTools.map((t) => t.name)).toContain("edit_html");

    const slidesTools = await provider.listTools({
      agentId: "a1",
      allowWrites: false,
      slides: true,
    });
    expect(slidesTools.map((t) => t.name)).toContain("render_slides");
    expect(slidesTools.map((t) => t.name)).toContain("edit_slides");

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

  it("caps render_table display at 300 rows while exporting full dataset CSV via ParquetSlotCache", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const parquetCache = new ParquetSlotCache(tempDirs[tempDirs.length - 1]!);
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      parquetCache,
      emitEvent: () => {},
    });

    const total = 350;
    await parquetCache.writeOrReadSlot({
      userId: "u_alice",
      dataSourceId: "demo_db",
      datasetName: "orders_q3",
      sql: "SELECT id, amount FROM orders",
      maxRows: 1000,
      previewLimit: 10,
      stream: async function* () {
        const rows = Array.from({ length: total }, (_, i) => ({
          id: i + 1,
          amount: (i + 1) * 10.5,
        }));
        yield {
          columns: [
            { name: "id", type: "BIGINT" },
            { name: "amount", type: "DOUBLE" },
          ],
          rows,
        };
      },
    });

    const res = (await provider.invoke(
      "render_table",
      { title: "Orders Q3", datasetRef: "orders_q3" },
      ctx,
    )) as ToolOutcome;
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("unexpected");
    const itemId = (res.data as { itemId: string }).itemId;

    const item = kernel.store.history.getSessionCanvasItem(session.id, itemId);
    const payload = item?.blocks[0]?.payload as TableBlockPayload;
    expect(payload.rows).toHaveLength(300);
    expect(payload.totalRows).toBe(350);
    expect(payload.truncated).toBe(true);
    expect(payload.datasetRef).toBe("orders_q3");

    const exported = await parquetCache.exportSlotCsv("u_alice", "orders_q3");
    expect(exported.totalRows).toBe(350);
    expect(exported.csv.split("\r\n")).toHaveLength(351);
    await kernel.shutdown();
  });

  it("enforces session/user scoping on sandbox image refs and path jail on workspace images", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const rootDir = tempDirs[tempDirs.length - 1]!;
    const spaceDir = join(rootDir, "space");
    const dataDir = join(rootDir, "data");
    mkdirSync(spaceDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const samplePng = Buffer.from("89504e470d0a1a0a", "hex");
    writeFileSync(join(spaceDir, "plot.png"), samplePng);
    writeFileSync(join(dataDir, "secret.png"), samplePng);

    const sandboxOutputs = new SandboxOutputRegistry({
      store: kernel.store,
      blobs: kernel.blobs,
    });
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      sandboxOutputs,
      spaceDir,
      dataDir,
      emitEvent: () => {},
    });

    const [imgRef] = await sandboxOutputs.promoteOutputs(
      [
        {
          kind: "image",
          title: "Distribution",
          mimeType: "image/png",
          base64: samplePng.toString("base64"),
        },
      ],
      ctx,
    );
    expect(imgRef?.ref).toBeTruthy();

    // Owning session/user can render sandbox image ref
    const okRef = (await provider.invoke(
      "render_image",
      { title: "Plot", ref: imgRef!.ref },
      ctx,
    )) as ToolOutcome;
    expect(okRef.ok).toBe(true);
    const okItem = kernel.store.history.listSessionCanvasItems(session.id)[0];
    const imgPayload = okItem?.blocks[0]?.payload as ImageBlockPayload;
    expect(imgPayload.blobPath).toBe(imgRef!.blobPath);
    expect(kernel.store.history.hasUserBlobRef("u_alice", imgPayload.blobPath!)).toBe(true);
    expect(kernel.store.history.hasUserBlobRef("u_bob", imgPayload.blobPath!)).toBe(false);

    // Cross-session or cross-user ref is rejected
    const crossUser = (await provider.invoke(
      "render_image",
      { title: "Stolen", ref: imgRef!.ref },
      { ...ctx, userId: "u_bob" },
    )) as ToolOutcome;
    expect(crossUser.ok).toBe(false);

    // Remote URLs are forbidden
    const remote = (await provider.invoke(
      "render_image",
      { title: "Remote", path: "https://example.com/a.png" },
      ctx,
    )) as ToolOutcome;
    expect(remote.ok).toBe(false);
    if (!remote.ok) expect(remote.error.code).toBe("POLICY_DENIED");

    // Workspace file inside spaceDir succeeds; escaping into dataDir is blocked
    const localOk = (await provider.invoke(
      "render_image",
      { title: "Local Plot", path: "plot.png" },
      ctx,
    )) as ToolOutcome;
    expect(localOk.ok).toBe(true);

    const escaped = (await provider.invoke(
      "render_image",
      { title: "Secret", path: "../data/secret.png" },
      ctx,
    )) as ToolOutcome;
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.error.code).toBe("POLICY_DENIED");

    await kernel.shutdown();
  });

  it("renders ECharts, Plotly, and sandbox emit_chart refs while blocking unsafe ECharts options", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const sandboxOutputs = new SandboxOutputRegistry({
      store: kernel.store,
      blobs: kernel.blobs,
    });
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      sandboxOutputs,
      emitEvent: () => {},
    });

    // Valid ECharts JSON option succeeds
    const ecOk = (await provider.invoke(
      "render_chart",
      {
        title: "Revenue Trend",
        option: {
          xAxis: { type: "category", data: ["Q1", "Q2", "Q3"] },
          yAxis: { type: "value" },
          series: [{ type: "bar", data: [120, 200, 150] }],
        },
      },
      ctx,
    )) as ToolOutcome;
    expect(ecOk.ok).toBe(true);

    // Function string and remote image URL in ECharts option are blocked
    expect(
      validateEChartsOption({ tooltip: { formatter: "function(p) { return p.value; }" } }).ok,
    ).toBe(false);
    expect(
      validateEChartsOption({ series: [{ symbol: "image://https://evil.example/x.png" }] }).ok,
    ).toBe(false);
    const unsafeRes = (await provider.invoke(
      "render_chart",
      { title: "Unsafe", option: { tooltip: { formatter: "(p) => p.name" } } },
      ctx,
    )) as ToolOutcome;
    expect(unsafeRes.ok).toBe(false);
    if (!unsafeRes.ok) expect(unsafeRes.error.code).toBe("POLICY_DENIED");

    // Sandbox Plotly figure ref promotes and renders cleanly
    const plotlyJson = JSON.stringify({
      data: [{ type: "box", y: [1, 2, 3, 4, 10] }],
      layout: { title: "Distribution" },
    });
    const [chartRef] = await sandboxOutputs.promoteOutputs(
      [
        {
          kind: "plotly",
          title: "Distribution",
          mimeType: "application/json",
          traceTypes: ["box"],
          base64: Buffer.from(plotlyJson, "utf8").toString("base64"),
        },
      ],
      ctx,
    );
    const plOk = (await provider.invoke(
      "render_chart",
      { title: "Box Plot", ref: chartRef!.ref },
      ctx,
    )) as ToolOutcome;
    expect(plOk.ok).toBe(true);
    if (!plOk.ok) throw new Error("unexpected");
    const plItem = kernel.store.history.getSessionCanvasItem(
      session.id,
      (plOk.data as { itemId: string }).itemId,
    );
    const plPayload = plItem?.blocks[0]?.payload as ChartBlockPayload;
    expect(plPayload.engine).toBe("plotly");
    expect(plPayload.figure?.data).toHaveLength(1);

    await kernel.shutdown();
  });

  it("gates render_a2ui behind caps.a2ui, normalizes/validates v1.0 surfaces, and folds updates", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: () => {},
    });

    const offTools = await provider.listTools({ agentId: "general", allowWrites: false });
    expect(offTools.some((t) => t.name === "render_a2ui")).toBe(false);

    const onTools = await provider.listTools({
      agentId: "analyst",
      allowWrites: false,
      a2ui: true,
    });
    expect(onTools.some((t) => t.name === "render_a2ui")).toBe(true);
    const promptBlocks = provider.promptBlocks(
      { agentId: "analyst", allowWrites: false, a2ui: true },
      new Set(onTools.map((t) => t.name)),
    );
    expect(promptBlocks.some((b) => b.id === "a2ui-catalog")).toBe(true);

    // Rejects legacy v0.8 keys and input controls on Canvas display profile
    const v08Err = (await provider.invoke(
      "render_a2ui",
      { title: "Legacy", messages: [{ surfaceUpdate: { surfaceId: "s1", components: [] } }] },
      ctx,
    )) as ToolOutcome;
    expect(v08Err.ok).toBe(false);

    const formOnCanvasErr = (await provider.invoke(
      "render_a2ui",
      {
        title: "Form",
        messages: [
          {
            createSurface: {
              surfaceId: "s_form",
              components: [{ id: "root", component: "TextField", label: "Name" }],
            },
          },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(formOnCanvasErr.ok).toBe(false);

    // Accepts valid v1.0 surface, normalizes misplaced outer components, and folds dataModel update
    const created = (await provider.invoke(
      "render_a2ui",
      {
        title: "KPI Overview",
        messages: [
          {
            createSurface: {
              surfaceId: "kpi_main",
              components: [
                { id: "root", component: "Column", children: ["k1"] },
                { id: "k1", component: "KpiCard", label: "Revenue", value: { "@path": "/rev" } },
              ],
              dataModel: { rev: 1200 },
            },
          },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(created.ok).toBe(true);

    const updated = (await provider.invoke(
      "render_a2ui",
      {
        title: "KPI Overview",
        messages: [
          {
            surfaceId: "kpi_main",
            updateDataModel: { path: "/rev", value: 1850 },
          },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(updated.ok).toBe(true);

    const hydrated = kernel.store.history.getSessionCanvasItem(session.id, "kpi_main");
    expect(hydrated?.revision).toBe(2);
    const a2uiPayload = hydrated?.blocks[0]?.payload as A2uiBlockPayload;
    expect(a2uiPayload.messages).toHaveLength(2);
    expect(a2uiPayload.catalogId).toBe("nango/workspace@1");

    // Chat form profile allows input controls like TextField and Button
    const formCheck = validateA2uiMessages(
      [
        {
          createSurface: {
            surfaceId: "deploy_form",
            components: [
              { id: "root", component: "Column", children: ["env", "btn"] },
              { id: "env", component: "TextField", label: "Environment" },
              { id: "btn", component: "Button", label: "Deploy" },
            ],
          },
        },
      ],
      A2UI_CHAT_FORM_SET,
    );
    expect(formCheck.ok).toBe(true);

    await kernel.shutdown();
  });

  it("renders slides, applies incremental insert/replace/delete edits, and preserves slide IDs", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: () => {},
    });

    const created = (await provider.invoke(
      "render_slides",
      {
        title: "Architecture Deck",
        slides: [
          { id: "s1", layout: "title", title: "Nango V2" },
          { id: "s2", layout: "content", title: "Goals", bullets: ["Fast", "Local"] },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(created.ok).toBe(true);
    const itemId = (created as { ok: true; data: { itemId: string } }).data.itemId;

    // Replace keeps target slide ID immutable
    const replaced = (await provider.invoke(
      "edit_slides",
      {
        itemId,
        action: "replace",
        targetSlideIds: ["s2"],
        slides: [{ id: "ignored_id", title: "Updated Goals", bullets: ["Secure"] }],
      },
      ctx,
    )) as ToolOutcome;
    expect(replaced.ok).toBe(true);

    // Insert after s1
    const inserted = (await provider.invoke(
      "edit_slides",
      {
        itemId,
        action: "insert",
        targetSlideIds: ["s1"],
        slides: [{ id: "s1b", title: "Agenda" }],
      },
      ctx,
    )) as ToolOutcome;
    expect(inserted.ok).toBe(true);

    // Deleting all slides is rejected by applySlideEdit contract
    const slidesPayload = kernel.store.history.getSessionCanvasItem(session.id, itemId)?.blocks[0]
      ?.payload as SlidesBlockPayload | undefined;
    const doc = slidesPayload!.doc;
    expect(doc.slides.map((s) => s.id)).toEqual(["s1", "s1b", "s2"]);
    expect(doc.slides[2]?.title).toBe("Updated Goals");
    expect(
      applySlideEdit(doc, { action: "delete", targetSlideIds: ["s1", "s1b", "s2"] }).changed,
    ).toBe(false);

    await kernel.shutdown();
  });

  it("serves static-only MCP Apps sandbox proxy and enforces exclusive mcp-app cards", async () => {
    const { kernel, session, ctx } = createTestKernel();
    const provider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: () => {},
    });

    provider.emitMcpAppItem({
      serverId: "demo-mcp",
      toolName: "demo-mcp_board",
      rawToolName: "board",
      resourceUri: "ui://board",
      html: "<h1>MCP App</h1>",
      toolInput: { view: "sprint" },
      toolResult: { ok: true },
      ctx,
    });

    const items = kernel.store.history.listSessionCanvasItems(session.id);
    expect(items).toHaveLength(1);
    const appItem = items[0]!;
    const appPayload = appItem.blocks[0]?.payload as McpAppBlockPayload;
    expect(appPayload.serverId).toBe("demo-mcp");
    expect(appPayload.html).toBe("<h1>MCP App</h1>");

    // Appending another block onto an exclusive mcp-app card is rejected
    const appendErr = (await provider.invoke(
      "render_markdown",
      { itemId: appItem.id, title: "Nope", mode: "append", markdown: "extra" },
      ctx,
    )) as ToolOutcome;
    expect(appendErr.ok).toBe(false);

    // SandboxOriginServer serves ONLY /sandbox-proxy.html and 404s /api/*
    const sandboxServer = new SandboxOriginServer();
    try {
      const origin = await sandboxServer.start(0);
      const proxyRes = await fetch(`${origin}/sandbox-proxy.html`);
      expect(proxyRes.status).toBe(200);
      expect(await proxyRes.text()).toContain('sandbox="allow-scripts"');

      const apiRes = await fetch(`${origin}/api/health`);
      expect(apiRes.status).toBe(404);
    } finally {
      await sandboxServer.close();
    }

    await kernel.shutdown();
  });

  it("allows canvas tools through SecurityGateway when agent has explicit allowedTools and flattens A2UI props wrapper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nango-canvas-sec-"));
    tempDirs.push(dir);
    const spaceDir = join(dir, "space");
    const dataDir = join(dir, "data");
    const kernel = new NangoKernel({ dataDir });
    const ws = new WorkspaceManager(spaceDir);

    saveAgentFile(spaceDir, "analyst", {
      name: "Analyst",
      allowedTools: ["read_file"],
      a2ui: true,
      slides: false,
    });
    ws.reload();
    ws.syncSecurity(kernel.security);

    const check = (toolName: string) =>
      kernel.security.evaluateToolCall({
        agentId: "analyst",
        toolName,
        args: {},
        isWrite: false,
        unattended: false,
        workingDir: spaceDir,
      });

    expect(check("render_report").action).toBe("allow");
    expect(check("render_a2ui").action).toBe("allow");
    expect(check("suggest_replies").action).toBe("allow");
    expect(check("ask").action).toBe("allow");
    expect(check("render_html").action).toBe("deny");
    expect(check("render_slides").action).toBe("deny");

    // Verify normalizeA2uiMessages flattens `props` wrappers and maps updateDataModel.data -> value.
    const res = validateA2uiMessages(
      [
        {
          version: "v1.0",
          updateComponents: {
            surfaceId: "s1",
            components: [{ id: "k1", component: "KpiCard", props: { label: "CPU", value: "45%" } }],
          },
        },
        {
          version: "1.0",
          updateDataModel: { surfaceId: "s1", data: { cpu: 45 } },
        },
      ],
      A2UI_CANVAS_DISPLAY_SET,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const msg = res.messages[0];
      expect(msg?.version).toBe("1.0");
      expect(msg && "updateComponents" in msg ? msg.updateComponents.components[0] : null).toEqual({
        id: "k1",
        component: "KpiCard",
        label: "CPU",
        value: "45%",
      });
      const dm = res.messages[1];
      expect(dm && "updateDataModel" in dm ? dm.updateDataModel : null).toEqual({
        surfaceId: "s1",
        value: { cpu: 45 },
      });
    }

    // Strict v1.0 key validation rejects unknown op-body and top-level keys on the server.
    const strictErr = validateA2uiMessages(
      [
        {
          version: "1.0",
          extraTop: true,
          updateDataModel: { surfaceId: "s1", value: { ok: true } },
        },
        {
          version: "1.0",
          updateDataModel: { surfaceId: "s1", value: 1, bogusKey: 2 },
        },
      ],
      A2UI_CANVAS_DISPLAY_SET,
    );
    expect(strictErr.ok).toBe(false);
    if (!strictErr.ok) {
      expect(strictErr.errors.join("\n")).toContain("unrecognized top-level key(s): extraTop");
      expect(strictErr.errors.join("\n")).toContain("unrecognized key(s): bogusKey");
    }

    // render_a2ui resolves sandbox out_... image refs into /api/blobs/raw URLs and strips ref/alt.
    const sbxReg = new SandboxOutputRegistry({ store: kernel.store, blobs: kernel.blobs });
    const ses = kernel.createSession({ userId: "alice", activeAgentId: "analyst" });
    const task = kernel.store.createTask({
      sessionId: ses.id,
      title: "Plot",
      goal: "Plot",
      status: "running",
    });
    const run = kernel.store.createRun({
      taskId: task.id,
      executorKind: "builtin",
      agentId: "analyst",
    });
    const [imgRef] = await sbxReg.promoteOutputs(
      [
        {
          kind: "image",
          title: "Pairplot",
          mimeType: "image/png",
          base64: Buffer.from("png-bytes").toString("base64"),
        },
      ],
      {
        sessionId: ses.id,
        userId: "alice",
        taskId: task.id,
        runId: run.id,
        agentId: "analyst",
        workingDir: spaceDir,
        unattended: false,
        signal: new AbortController().signal,
      },
    );
    const uiProvider = new CanvasToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      emitEvent: () => {},
      sandboxOutputs: sbxReg,
    });
    const uiRes = (await uiProvider.invoke(
      "render_a2ui",
      {
        title: "A2UI with Sandbox Image",
        messages: [
          {
            version: "1.0",
            createSurface: { surfaceId: "s_img", catalogId: "nango/workspace@1" },
          },
          {
            version: "1.0",
            updateComponents: {
              surfaceId: "s_img",
              components: [
                { id: "root", component: "Column", children: ["img1"] },
                { id: "img1", component: "Image", url: imgRef!.ref, alt: "stripped" },
              ],
            },
          },
        ],
      },
      {
        sessionId: ses.id,
        userId: "alice",
        taskId: task.id,
        runId: run.id,
        agentId: "analyst",
        workingDir: spaceDir,
        unattended: false,
        signal: new AbortController().signal,
      },
    )) as ToolOutcome;
    expect(uiRes.ok).toBe(true);
    const savedUi = kernel.store.history.getSessionCanvasItem(ses.id, "s_img");
    const a2uiPayload = savedUi?.blocks[0]?.payload as A2uiBlockPayload;
    const uc = a2uiPayload.messages.find((m) => "updateComponents" in m);
    const imgComp =
      uc && "updateComponents" in uc
        ? uc.updateComponents.components.find((c) => c.id === "img1")
        : undefined;
    expect(imgComp).toEqual({
      id: "img1",
      component: "Image",
      url: `/api/blobs/raw?path=${encodeURIComponent(imgRef!.blobPath!)}&mime=image%2Fpng`,
    });

    await kernel.shutdown();
  });
});
