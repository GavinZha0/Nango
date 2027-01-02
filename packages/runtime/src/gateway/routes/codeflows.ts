import {
  NangoError,
  type CanvasBlock,
  type CanvasUpsertPayload,
  type CodeflowBlockPayload,
  type CodeflowRunResult,
  type PublishCodeflowRequest,
  type RunCodeflowRequest,
} from "@nango/shared";
import type { Hono } from "hono";
import { summarizeBlocks } from "../../tools/canvas/helpers.js";
import type { GatewayRouteContext } from "../server.js";

const MAX_CACHED_RUNS = 100;

export function registerCodeflowRoutes(app: Hono, ctx: GatewayRouteContext): void {
  const recentRuns = new Map<string, { userId: string; result: CodeflowRunResult }>();
  const requireStore = () => {
    if (!ctx.codeflows) {
      throw new NangoError("INVALID_STATE", "Codeflow store is not configured.");
    }
    return ctx.codeflows;
  };

  app.get("/api/codeflows", async (c) => {
    return c.json({ items: await requireStore().list() });
  });

  app.get("/api/codeflows/groups", (c) => {
    return c.json({ groups: requireStore().listGroups() });
  });

  // SECURITY: Reads draft source server-side from run_event/BlobStore; never trusts client-posted code.
  app.post("/api/codeflows/publish", async (c) => {
    const store = requireStore();
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => null)) as Partial<PublishCodeflowRequest> | null;
    if (
      !body ||
      typeof body.sessionId !== "string" ||
      typeof body.itemId !== "string" ||
      typeof body.revision !== "number"
    ) {
      throw new NangoError(
        "INVALID_STATE",
        "sessionId, itemId, and numeric revision are required.",
      );
    }

    ctx.kernel.store.assertSessionOwner(body.sessionId, userId);
    const canvasItem = ctx.kernel.store.history.getSessionCanvasItem(
      body.sessionId,
      body.itemId,
      body.revision,
    );
    if (
      !canvasItem ||
      canvasItem.blocks.length !== 1 ||
      canvasItem.blocks[0]?.kind !== "codeflow"
    ) {
      throw new NangoError(
        "NOT_FOUND",
        `Codeflow draft '${body.itemId}' at revision ${body.revision} not found.`,
      );
    }
    const draft = canvasItem.blocks[0].payload as CodeflowBlockPayload;
    const result = await store.publish({
      code: draft.code,
      group: body.group ?? draft.fromGroup,
      slug: body.slug ?? draft.fromSlug,
      title: body.title ?? draft.title,
      baseHash: draft.baseHash,
      force: body.force === true,
    });
    return c.json(result, result.created ? 201 : 200);
  });

  app.post("/api/codeflows/run", async (c) => {
    const store = requireStore();
    if (!ctx.runCodeflowDirect) {
      throw new NangoError("INVALID_STATE", "Codeflow runner is not configured.");
    }
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => null)) as Partial<RunCodeflowRequest> | null;
    if (!body) throw new NangoError("INVALID_STATE", "Request body is required.");

    let code: string | null = null;
    let title: string | undefined;
    let draftCtx: {
      sessionId: string;
      itemId: string;
      revision: number;
      draft: CodeflowBlockPayload;
      provenance: { sessionId: string; taskId: string; runId: string };
    } | null = null;

    if (body.sessionId && body.itemId) {
      ctx.kernel.store.assertSessionOwner(body.sessionId, userId);
      const item = ctx.kernel.store.history.getSessionCanvasItem(
        body.sessionId,
        body.itemId,
        body.revision,
      );
      if (item?.blocks.length === 1 && item.blocks[0]?.kind === "codeflow") {
        const draft = item.blocks[0].payload as CodeflowBlockPayload;
        code = draft.code;
        title = draft.title;
        draftCtx = {
          sessionId: body.sessionId,
          itemId: body.itemId,
          revision: item.revision,
          draft,
          provenance: item.provenance,
        };
      }
    } else if (body.group && body.slug) {
      const detail = await store.get(body.group, body.slug);
      if (detail) {
        code = detail.code;
        title = detail.title;
      }
    }
    if (!code) {
      throw new NangoError("NOT_FOUND", "Codeflow draft or published file not found.");
    }

    const result: CodeflowRunResult = await ctx.runCodeflowDirect({
      userId,
      code,
      title,
      inputs: body.inputs,
      signal: c.req.raw.signal,
    });
    if (recentRuns.size >= MAX_CACHED_RUNS) {
      const oldest = recentRuns.keys().next().value;
      if (oldest) recentRuns.delete(oldest);
    }
    recentRuns.set(result.runId, { userId, result });

    // Persist manual draft re-runs into canvas.upsert so reload and Save-as-Artifact use the latest result.
    if (draftCtx) {
      const nextPayload: CodeflowBlockPayload = {
        ...draftCtx.draft,
        inputs: result.inputs,
        status: "completed",
        blocks: result.blocks,
        steps: result.steps,
        error: undefined,
        lastRunId: result.runId,
      };
      const blocks: CanvasBlock[] = [
        { blockId: "codeflow", kind: "codeflow", payload: nextPayload },
      ];
      const ext = ctx.kernel.blobs.maybeExternalize(blocks, "application/json");
      const nextRev = draftCtx.revision + 1;
      const upsertPayload: CanvasUpsertPayload = {
        itemId: draftCtx.itemId,
        title: nextPayload.title,
        revision: nextRev,
        blockKinds: ["codeflow"],
        ...(ext.blobRef ? { blobRef: ext.blobRef } : { blocks }),
        summary: summarizeBlocks(blocks),
        provenance: draftCtx.provenance,
      };
      const runRecord = ctx.kernel.store.getRun(draftCtx.provenance.runId);
      if (runRecord) {
        const ev = ctx.kernel.store.appendRunEvent(
          runRecord.id,
          runRecord.stepCursor,
          "canvas.upsert",
          upsertPayload,
        );
        ctx.kernel.emit("event", {
          type: "canvas.upsert",
          runId: runRecord.id,
          taskId: draftCtx.provenance.taskId,
          sessionId: draftCtx.sessionId,
          userId,
          stepNo: ev.stepNo,
          seq: ev.seq,
          timestamp: ev.createdAt,
          payload: upsertPayload,
        });
      }
    }

    return c.json(result);
  });

  // SECURITY: Reads the server-cached run result by runId; never trusts client-posted blocks.
  app.post("/api/codeflows/:group/:slug/save-artifact", async (c) => {
    if (!ctx.artifacts) {
      throw new NangoError("INVALID_STATE", "Artifact store is not configured.");
    }
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      runId?: unknown;
      title?: unknown;
      folder?: unknown;
    } | null;
    if (!body || typeof body.runId !== "string" || !body.runId.trim()) {
      throw new NangoError("INVALID_STATE", "runId is required.");
    }
    const cached = recentRuns.get(body.runId);
    if (!cached || cached.userId !== userId) {
      throw new NangoError(
        "NOT_FOUND",
        "Codeflow run result not found. Run it again before saving.",
      );
    }
    const saved = ctx.artifacts.saveFromBlocks({
      userId,
      title: typeof body.title === "string" && body.title.trim() ? body.title : cached.result.title,
      folder: typeof body.folder === "string" ? body.folder : c.req.param("group"),
      blocks: cached.result.blocks,
      runId: cached.result.runId,
    });
    return c.json(saved, 201);
  });

  app.get("/api/codeflows/:group/:slug", async (c) => {
    const detail = await requireStore().get(c.req.param("group"), c.req.param("slug"));
    if (!detail) throw new NangoError("NOT_FOUND", "Codeflow not found.");
    return c.json(detail);
  });

  app.get("/api/codeflows/:group/:slug/versions", (c) => {
    return c.json({
      versions: requireStore().listVersions(c.req.param("group"), c.req.param("slug")),
    });
  });

  app.post("/api/codeflows/:group/:slug/restore", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { version?: unknown } | null;
    if (!body || typeof body.version !== "number" || !Number.isInteger(body.version)) {
      throw new NangoError("INVALID_STATE", "Numeric version is required.");
    }
    const restored = await requireStore().restoreVersion(
      c.req.param("group"),
      c.req.param("slug"),
      body.version,
    );
    return c.json({ codeflow: restored });
  });

  app.delete("/api/codeflows/:group/:slug", (c) => {
    const deleted = requireStore().delete(c.req.param("group"), c.req.param("slug"));
    if (!deleted) throw new NangoError("NOT_FOUND", "Codeflow not found.");
    return c.json({ ok: true });
  });
}
