import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import type { ImageBlockPayload, ToolExecContext, ToolOutcome } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../../src/artifacts/store.js";
import { LocalAuthManager } from "../../src/gateway/auth.js";
import { RuntimeGateway, isLoopbackHost } from "../../src/gateway/server.js";
import { CanvasToolProvider } from "../../src/tools/canvas.js";
import { WorkspaceManager } from "../../src/workspace/watcher.js";

const cleanups: Array<() => void> = [];

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "nango-share-test-"));
  const dataDir = join(root, "data");
  const spaceDir = join(root, "space");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  const kernel = new NangoKernel({ dataDir });
  const workspace = new WorkspaceManager(spaceDir);
  cleanups.push(() => {
    workspace.stop();
    kernel.store.db.close();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Windows fs.watch handle release can lag slightly behind test teardown.
    }
  });
  const auth = new LocalAuthManager(dataDir);
  const { token: authToken, user } = auth.setup({
    email: "alice@example.com",
    displayName: "Alice",
    password: "password-123",
  });

  const session = kernel.createSession({ userId: user.userId, activeAgentId: "general" });
  const task = kernel.store.createTask({
    sessionId: session.id,
    agentId: "general",
    executorKind: "builtin",
    strategy: "react",
    title: "Share test",
    goal: "Create and share artifact",
  });
  const run = kernel.store.createRun({
    taskId: task.id,
    executorKind: "builtin",
    agentId: "general",
  });
  const ctx: ToolExecContext = {
    sessionId: session.id,
    userId: user.userId,
    taskId: task.id,
    runId: run.id,
    agentId: "general",
    workingDir: null,
    unattended: false,
    signal: new AbortController().signal,
  };
  const canvas = new CanvasToolProvider({
    store: kernel.store,
    blobs: kernel.blobs,
    spaceDir,
    dataDir,
    emitEvent: () => {},
  });
  const artifacts = new LocalArtifactStore({
    spaceDir,
    store: kernel.store,
    blobs: kernel.blobs,
  });

  return {
    root,
    dataDir,
    spaceDir,
    kernel,
    workspace,
    auth,
    authToken,
    user,
    session,
    ctx,
    canvas,
    artifacts,
  };
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("Artifact LAN sharing", () => {
  it("pins versions, hashes tokens, rewrites asset URLs, survives index rebuild, and honors expiry/revoke/delete", async () => {
    const { spaceDir, kernel, session, user, ctx, canvas, artifacts } = createFixture();
    const samplePng = Buffer.from("89504e470d0a1a0a0000000d", "hex");
    writeFileSync(join(spaceDir, "chart.png"), samplePng);

    const r1 = (await canvas.invoke(
      "render_report",
      {
        title: "Sales Summary",
        blocks: [
          { kind: "markdown", markdown: "# V1 Summary" },
          { kind: "image", path: "chart.png", caption: "Chart" },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(r1.ok).toBe(true);
    const itemId = (r1 as { ok: true; data: { itemId: string } }).data.itemId;

    const savedV1 = artifacts.saveFromCanvas({
      sessionId: session.id,
      userId: user.userId,
      itemId,
      revision: 1,
      folder: "reports",
    });

    // Save v2 so we can verify share stays pinned to v1
    await canvas.invoke(
      "render_report",
      { itemId, title: "Sales Summary", blocks: [{ kind: "markdown", markdown: "# V2 Summary" }] },
      ctx,
    );
    artifacts.saveFromCanvas({
      sessionId: session.id,
      userId: user.userId,
      itemId,
      revision: 2,
    });

    const t0 = new Date("2027-01-01T00:00:00.000Z");
    const { share, token } = artifacts.createShare({
      artifactId: savedV1.artifact.id,
      version: 1,
      ttlSec: 3_600,
      userId: user.userId,
      now: t0,
    });

    // Database stores only SHA-256 hash, never plaintext token
    const row = kernel.store.db.sqlite
      .prepare("SELECT token_hash FROM artifact_share WHERE id = ?")
      .get(share.id) as { token_hash: string };
    expect(row.token_hash).not.toBe(token);
    expect(row.token_hash).toHaveLength(64);

    // Rebuilding artifact index must keep active shares intact
    artifacts.reconcileIndex();
    expect(artifacts.listShares(savedV1.artifact.id, t0)).toHaveLength(1);

    // Resolve returns pinned v1 with rewritten share asset URL and increments viewCount
    const resolved = artifacts.resolveShare(token, { now: new Date(t0.getTime() + 1000) });
    expect(resolved).not.toBeNull();
    expect(resolved!.version).toBe(1);
    const imgPayload = resolved!.blocks[1]!.payload as ImageBlockPayload;
    expect(imgPayload.assetUrl).toMatch(new RegExp(`^/api/share/${token}/assets/`));

    const filename = imgPayload.assetUrl!.split("/").pop()!;
    const asset = artifacts.readSharedAsset(token, filename, new Date(t0.getTime() + 1000));
    expect(asset?.bytes.equals(samplePng)).toBe(true);
    expect(artifacts.listShares(savedV1.artifact.id, t0)[0]!.viewCount).toBe(1);

    // Expired share returns null
    expect(artifacts.resolveShare(token, { now: new Date(t0.getTime() + 3_601_000) })).toBeNull();

    // Revoked share returns null
    expect(artifacts.revokeShare(share.id, t0)).toBe(true);
    expect(artifacts.resolveShare(token, { now: new Date(t0.getTime() + 2000) })).toBeNull();

    // Deleting artifact cascades cleanup of active shares
    const { token: token2 } = artifacts.createShare({
      artifactId: savedV1.artifact.id,
      version: 2,
      ttlSec: 3_600,
      userId: user.userId,
      now: t0,
    });
    expect(artifacts.delete(savedV1.artifact.id)).toBe(true);
    expect(artifacts.resolveShare(token2, { now: new Date(t0.getTime() + 2000) })).toBeNull();
  });

  it("disables sharing on loopback (127.0.0.1) and serves unauthenticated read-only snapshots on LAN bindings", async () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.20")).toBe(false);

    const { spaceDir, kernel, workspace, auth, authToken, user, session, ctx, canvas, artifacts } =
      createFixture();
    const samplePng = Buffer.from("89504e470d0a1a0a", "hex");
    writeFileSync(join(spaceDir, "plot.png"), samplePng);

    const r1 = (await canvas.invoke(
      "render_image",
      { title: "Plot", path: "plot.png" },
      ctx,
    )) as ToolOutcome;
    const itemId = (r1 as { ok: true; data: { itemId: string } }).data.itemId;
    const saved = artifacts.saveFromCanvas({
      sessionId: session.id,
      userId: user.userId,
      itemId,
      revision: 1,
    });

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };

    // 1. Loopback-bound gateway disables sharing directly
    const loopbackGw = new RuntimeGateway({ kernel, workspace, auth, artifacts });
    const loopbackInfo = await loopbackGw.start(0, "127.0.0.1");
    try {
      const listRes = await fetch(`${loopbackInfo.url}/api/artifacts/${saved.artifact.id}/shares`, {
        headers: authHeaders,
      });
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toEqual({ enabled: false, items: [] });

      const createRes = await fetch(
        `${loopbackInfo.url}/api/artifacts/${saved.artifact.id}/shares`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ version: 1, ttlSec: 3_600 }),
        },
      );
      expect(createRes.status).toBe(403);
    } finally {
      await loopbackGw.close();
    }

    // 2. Non-loopback (0.0.0.0) gateway enables LAN read-only sharing without auth
    const lanGw = new RuntimeGateway({ kernel, workspace, auth, artifacts });
    const lanInfo = await lanGw.start(0, "0.0.0.0");
    const baseUrl = `http://127.0.0.1:${lanInfo.port}`;
    try {
      const createRes = await fetch(`${baseUrl}/api/artifacts/${saved.artifact.id}/shares`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ version: 1, ttlSec: 86_400 }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        share: { id: string };
        token: string;
        path: string;
        url: string;
      };
      expect(created.path).toBe(`/s/${created.token}`);
      expect(created.url).toContain(`/s/${created.token}`);

      // Unauthenticated GET succeeds with security headers and stripped metadata
      const pubRes = await fetch(`${baseUrl}/api/share/${created.token}`);
      expect(pubRes.status).toBe(200);
      expect(pubRes.headers.get("referrer-policy")).toBe("no-referrer");
      expect(pubRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(pubRes.headers.get("cache-control")).toBe("private, no-store");

      const body = (await pubRes.json()) as Record<string, unknown>;
      expect(body.title).toBe("Plot");
      expect(body.version).toBe(1);
      expect(body.sessionId).toBeUndefined();
      expect(body.userId).toBeUndefined();
      expect(body.provenance).toBeUndefined();

      const blocks = body.blocks as Array<{ payload: ImageBlockPayload }>;
      const assetUrl = blocks[0]!.payload.assetUrl!;
      expect(assetUrl).toMatch(new RegExp(`^/api/share/${created.token}/assets/`));

      // Unauthenticated asset fetch succeeds
      const assetRes = await fetch(`${baseUrl}${assetUrl}`);
      expect(assetRes.status).toBe(200);
      expect(Buffer.from(await assetRes.arrayBuffer()).equals(samplePng)).toBe(true);

      // Revoke -> subsequent access returns 404
      const delRes = await fetch(`${baseUrl}/api/shares/${created.share.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);

      const afterRevoke = await fetch(`${baseUrl}/api/share/${created.token}`);
      expect(afterRevoke.status).toBe(404);
    } finally {
      await lanGw.close();
    }
  });
});
