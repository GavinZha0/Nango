import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import type { ImageBlockPayload, ToolExecContext, ToolOutcome } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../../src/artifacts/store.js";
import { CanvasToolProvider } from "../../src/tools/canvas.js";

const tempDirs: string[] = [];

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "nango-artifacts-test-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const spaceDir = join(root, "space");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  const kernel = new NangoKernel({ dataDir });
  const session = kernel.createSession({ userId: "u_alice", activeAgentId: "general" });
  const task = kernel.store.createTask({
    sessionId: session.id,
    agentId: "general",
    executorKind: "builtin",
    strategy: "react",
    title: "Artifact test",
    goal: "Create and save canvas artifacts",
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
  return { root, dataDir, spaceDir, kernel, session, ctx, canvas, artifacts };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("LocalArtifactStore", () => {
  it("saves immutable versions, survives session deletion with materialized assets, and rebuilds index from manifests", async () => {
    const { spaceDir, kernel, session, ctx, canvas, artifacts } = createFixture();
    const samplePng = Buffer.from("89504e470d0a1a0a", "hex");
    writeFileSync(join(spaceDir, "chart.png"), samplePng);

    // 1. Create a Canvas report with markdown + image
    const r1 = (await canvas.invoke(
      "render_report",
      {
        title: "Q3 Report",
        blocks: [
          { kind: "markdown", markdown: "# Version 1" },
          { kind: "image", path: "chart.png", caption: "Q3 Chart" },
        ],
      },
      ctx,
    )) as ToolOutcome;
    expect(r1.ok).toBe(true);
    const itemId = (r1 as { ok: true; data: { itemId: string } }).data.itemId;

    // 2. Save revision 1 as Artifact v1
    const s1 = artifacts.saveFromCanvas({
      sessionId: session.id,
      userId: "u_alice",
      itemId,
      revision: 1,
      folder: "Analytics",
      title: "Q3 Executive Report",
    });
    expect(s1.created).toBe(true);
    expect(s1.version).toBe(1);
    expect(s1.artifact.folder).toBe("analytics");

    // Cross-user save attempt is rejected
    expect(() =>
      artifacts.saveFromCanvas({
        sessionId: session.id,
        userId: "u_bob",
        itemId,
        revision: 1,
      }),
    ).toThrow();

    // 3. Update Canvas item to revision 2 and Re-save as v2
    const r2 = (await canvas.invoke(
      "render_markdown",
      { itemId, title: "Q3 Report v2", markdown: "# Version 2 Updated" },
      ctx,
    )) as ToolOutcome;
    expect(r2.ok).toBe(true);

    const s2 = artifacts.saveFromCanvas({
      sessionId: session.id,
      userId: "u_alice",
      itemId,
      revision: 2,
    });
    expect(s2.created).toBe(false);
    expect(s2.version).toBe(2);
    expect(s2.artifact.id).toBe(s1.artifact.id);

    // 4. Delete source session; both v1 and v2 plus materialized image asset stay intact
    kernel.store.deleteSession(session.id);

    const v1 = artifacts.get(s1.artifact.id, 1);
    const v2 = artifacts.get(s1.artifact.id, 2);
    expect(v1?.snapshot.blocks).toHaveLength(2);
    expect((v1?.snapshot.blocks[0]?.payload as { markdown?: string } | undefined)?.markdown).toBe(
      "# Version 1",
    );
    expect((v2?.snapshot.blocks[0]?.payload as { markdown?: string } | undefined)?.markdown).toBe(
      "# Version 2 Updated",
    );

    const imgPayload = v1?.snapshot.blocks[1]?.payload as ImageBlockPayload;
    expect(imgPayload.assetUrl).toContain(`/api/artifacts/${s1.artifact.id}/assets/`);
    const filename = imgPayload.assetUrl!.split("/").pop()!;
    const asset = artifacts.readAsset(s1.artifact.id, filename);
    expect(asset?.bytes.equals(samplePng)).toBe(true);

    // 5. Wipe SQLite index and reconcile from disk manifests
    kernel.store.db.sqlite.prepare("DELETE FROM artifact_version").run();
    kernel.store.db.sqlite.prepare("DELETE FROM artifact").run();
    expect(artifacts.list()).toHaveLength(0);

    const rebuilt = artifacts.reconcileIndex();
    expect(rebuilt).toBe(1);
    const listed = artifacts.list({ folder: "analytics" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.latestVersion).toBe(2);

    // 6. Delete removes both disk bundle and index
    const bundleDir = join(spaceDir, "artifacts", s1.artifact.folder, s1.artifact.slug);
    expect(existsSync(bundleDir)).toBe(true);
    expect(artifacts.delete(s1.artifact.id)).toBe(true);
    expect(existsSync(bundleDir)).toBe(false);
    expect(artifacts.list()).toHaveLength(0);

    await kernel.shutdown();
  });
});
