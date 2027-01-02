// File-first snapshot Artifact storage (~/Nango/space/artifacts) with rebuildable SQLite index.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile, type BlobStore, type KernelStore } from "@nango/kernel";
import {
  IMAGE_EXT_BY_MIME,
  IMAGE_MIME_BY_EXT,
  NangoError,
  createId,
  type ArtifactDetailDto,
  type ArtifactKind,
  type ArtifactManifest,
  type ArtifactShareDto,
  type ArtifactShareTtlSec,
  type ArtifactSnapshot,
  type ArtifactStorage,
  type ArtifactSummaryDto,
  type ArtifactVersionMeta,
  type CanvasBlock,
  type ImageBlockPayload,
  type SaveArtifactRequest,
  type SaveArtifactResponse,
  type SavedCanvasArtifactRef,
  type SharedArtifactDto,
} from "@nango/shared";

const DEFAULT_FOLDER = "general";
const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;
const SAFE_ASSET_RE = /^[a-z0-9_-]+\.(png|jpg|jpeg|webp|gif|svg)$/i;
const SAFE_SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

function hashShareToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function mapShareRow(r: Record<string, unknown>): ArtifactShareDto {
  return {
    id: String(r.id),
    artifactId: String(r.artifact_id),
    version: Number(r.version),
    tokenPrefix: String(r.token_prefix),
    createdBy: String(r.created_by),
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    viewCount: Number(r.view_count ?? 0),
    lastViewedAt: (r.last_viewed_at as string | null) ?? null,
  };
}

function mapA2uiMessageComponents(
  block: CanvasBlock,
  transform: (comp: Record<string, unknown>) => Record<string, unknown>,
): CanvasBlock {
  const payload = block.payload as { messages?: Array<Record<string, unknown>> } | undefined;
  if (!payload || !Array.isArray(payload.messages)) return block;
  const messages = payload.messages.map((msg) => {
    const uc = msg.updateComponents as { components?: Array<Record<string, unknown>> } | undefined;
    if (uc && Array.isArray(uc.components)) {
      return { ...msg, updateComponents: { ...uc, components: uc.components.map(transform) } };
    }
    const cs = msg.createSurface as { components?: Array<Record<string, unknown>> } | undefined;
    if (cs && Array.isArray(cs.components)) {
      return { ...msg, createSurface: { ...cs, components: cs.components.map(transform) } };
    }
    return msg;
  });
  return { ...block, payload: { ...payload, messages } };
}

function rewriteShareAssetUrls(
  blocks: readonly CanvasBlock[],
  artifactId: string,
  rawToken: string,
): CanvasBlock[] {
  const sourcePrefix = `/api/artifacts/${encodeURIComponent(artifactId)}/assets/`;
  const targetPrefix = `/api/share/${encodeURIComponent(rawToken)}/assets/`;
  const rewrite = (url: string) =>
    url.startsWith(sourcePrefix) ? `${targetPrefix}${url.slice(sourcePrefix.length)}` : url;

  return blocks.map((block) => {
    if (block.kind === "image") {
      const payload = (block.payload ?? {}) as Partial<ImageBlockPayload>;
      if (typeof payload.assetUrl !== "string") return block;
      return { ...block, payload: { ...payload, assetUrl: rewrite(payload.assetUrl) } };
    }
    if (block.kind === "a2ui") {
      return mapA2uiMessageComponents(block, (comp) =>
        comp.component === "Image" && typeof comp.url === "string"
          ? { ...comp, url: rewrite(comp.url) }
          : comp,
      );
    }
    return block;
  });
}

function slugify(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function normalizeFolder(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_FOLDER;
  const slug = slugify(trimmed, DEFAULT_FOLDER);
  return SAFE_SEGMENT_RE.test(slug) ? slug : DEFAULT_FOLDER;
}

function deriveArtifactKind(blocks: readonly CanvasBlock[]): ArtifactKind {
  if (blocks.length === 1) return blocks[0]!.kind;
  const unique = new Set(blocks.map((b) => b.kind));
  return unique.size === 1 ? blocks[0]!.kind : "report";
}

function mapSummaryRow(r: Record<string, unknown>): ArtifactSummaryDto {
  return {
    id: String(r.id),
    folder: String(r.folder),
    slug: String(r.slug),
    title: String(r.title),
    kind: String(r.kind) as ArtifactKind,
    latestVersion: Number(r.latest_version),
    createdBy: String(r.created_by),
    updatedAt: String(r.updated_at),
    sourceSessionId: (r.source_session_id as string | null) ?? null,
    sourceItemId: (r.source_item_id as string | null) ?? null,
    sourceRevision:
      r.source_revision !== null && r.source_revision !== undefined
        ? Number(r.source_revision)
        : null,
    contentHash: String(r.content_hash),
  };
}

export interface LocalArtifactStoreOptions {
  spaceDir: string;
  store: KernelStore;
  blobs: BlobStore;
}

export class LocalArtifactStore implements ArtifactStorage {
  readonly id = "local-fs";
  readonly rootDir: string;
  private readonly store: KernelStore;
  private readonly blobs: BlobStore;

  constructor(opts: LocalArtifactStoreOptions) {
    this.rootDir = join(opts.spaceDir, "artifacts");
    this.store = opts.store;
    this.blobs = opts.blobs;
  }

  private bundleDir(folder: string, slug: string): string {
    return join(this.rootDir, folder, slug);
  }

  private pickUniqueSlug(folder: string, title: string): string {
    const base = slugify(title, "artifact");
    if (!existsSync(this.bundleDir(folder, base))) return base;
    for (let i = 2; i <= 999; i++) {
      const candidate = `${base}-${i}`;
      if (!existsSync(this.bundleDir(folder, candidate))) return candidate;
    }
    return `${base}-${createId("a").slice(-6).toLowerCase()}`;
  }

  private copyBlobToAsset(
    artifactId: string,
    assetsDir: string,
    blobPath: string,
    mimeType: string,
  ): string {
    const ext = IMAGE_EXT_BY_MIME[mimeType] ?? "png";
    const bytes = this.blobs.readBytes({
      blobId: "",
      path: blobPath,
      sha256: "",
      sizeBytes: 0,
      preview: "",
      contentType: mimeType,
    });
    const sha = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const filename = `${sha}.${ext}`;
    mkdirSync(assetsDir, { recursive: true });
    const dest = join(assetsDir, filename);
    if (!existsSync(dest)) writeAtomicFile(dest, bytes);
    return `/api/artifacts/${encodeURIComponent(artifactId)}/assets/${encodeURIComponent(filename)}`;
  }

  // Copy BlobStore images into the artifact bundle so snapshots remain self-contained after session deletion.
  private materializeBlocks(
    artifactId: string,
    bundleDir: string,
    blocks: readonly CanvasBlock[],
  ): CanvasBlock[] {
    const assetsDir = join(bundleDir, "assets");
    return blocks.map((block) => {
      if (block.kind === "image") {
        const payload = (block.payload ?? {}) as Partial<ImageBlockPayload>;
        if (!payload.blobPath) return block;
        const mimeType = payload.mimeType ?? "image/webp";
        const nextPayload: ImageBlockPayload = {
          assetUrl: this.copyBlobToAsset(artifactId, assetsDir, payload.blobPath, mimeType),
          mimeType,
          ...(payload.alt ? { alt: payload.alt } : {}),
          ...(payload.caption ? { caption: payload.caption } : {}),
        };
        return { ...block, payload: nextPayload };
      }
      if (block.kind === "a2ui") {
        return mapA2uiMessageComponents(block, (comp) => {
          if (comp.component !== "Image" || typeof comp.url !== "string") return comp;
          if (!comp.url.startsWith("/api/blobs/raw?")) return comp;
          try {
            const parsed = new URL(comp.url, "http://localhost");
            const blobPath = parsed.searchParams.get("path");
            const mimeType = parsed.searchParams.get("mime") ?? "image/webp";
            if (!blobPath) return comp;
            return {
              ...comp,
              url: this.copyBlobToAsset(artifactId, assetsDir, blobPath, mimeType),
            };
          } catch {
            return comp;
          }
        });
      }
      return block;
    });
  }

  private indexManifest(manifest: ArtifactManifest): void {
    const latestMeta = manifest.versions[manifest.versions.length - 1];
    this.store.db.tx(() => {
      this.store.db.sqlite
        .prepare(
          `INSERT INTO artifact (
             id, folder, slug, title, kind, latest_version, created_by, updated_at,
             source_session_id, source_item_id, source_revision, content_hash
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             folder = excluded.folder,
             slug = excluded.slug,
             title = excluded.title,
             kind = excluded.kind,
             latest_version = excluded.latest_version,
             updated_at = excluded.updated_at,
             source_revision = excluded.source_revision,
             content_hash = excluded.content_hash`,
        )
        .run(
          manifest.id,
          manifest.folder,
          manifest.slug,
          manifest.title,
          manifest.kind,
          manifest.latestVersion,
          manifest.createdBy,
          manifest.updatedAt,
          manifest.sourceSessionId ?? null,
          manifest.sourceItemId ?? null,
          latestMeta?.sourceRevision ?? null,
          latestMeta?.contentHash ?? "",
        );

      for (const v of manifest.versions) {
        this.store.db.sqlite
          .prepare(
            `INSERT INTO artifact_version (
               artifact_id, version, created_at, created_by, provenance_json, size_bytes
             ) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(artifact_id, version) DO UPDATE SET
               provenance_json = excluded.provenance_json,
               size_bytes = excluded.size_bytes`,
          )
          .run(
            manifest.id,
            v.version,
            v.createdAt,
            v.createdBy,
            JSON.stringify(v.provenance),
            v.sizeBytes,
          );
      }
    });
  }

  // Rebuild SQLite index completely from ~/Nango/space/artifacts/**/manifest.json.
  reconcileIndex(): number {
    const manifests: ArtifactManifest[] = [];
    if (existsSync(this.rootDir)) {
      for (const folderEntry of readdirSync(this.rootDir, { withFileTypes: true })) {
        if (!folderEntry.isDirectory() || folderEntry.name.startsWith(".")) continue;
        const folderPath = join(this.rootDir, folderEntry.name);
        for (const slugEntry of readdirSync(folderPath, { withFileTypes: true })) {
          if (!slugEntry.isDirectory() || slugEntry.name.startsWith(".")) continue;
          const manifestPath = join(folderPath, slugEntry.name, "manifest.json");
          if (!existsSync(manifestPath)) continue;
          try {
            const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as ArtifactManifest;
            if (parsed?.id && parsed.title && Array.isArray(parsed.versions)) {
              manifests.push({
                ...parsed,
                folder: folderEntry.name,
                slug: slugEntry.name,
              });
            }
          } catch {
            // Skip malformed manifest files rather than failing boot.
          }
        }
      }
    }

    this.store.db.tx(() => {
      this.store.db.sqlite.prepare("DELETE FROM artifact_version").run();
      this.store.db.sqlite.prepare("DELETE FROM artifact").run();
      for (const m of manifests) {
        const latestMeta = m.versions[m.versions.length - 1];
        this.store.db.sqlite
          .prepare(
            `INSERT INTO artifact (
               id, folder, slug, title, kind, latest_version, created_by, updated_at,
               source_session_id, source_item_id, source_revision, content_hash
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            m.id,
            m.folder,
            m.slug,
            m.title,
            m.kind,
            m.latestVersion,
            m.createdBy,
            m.updatedAt,
            m.sourceSessionId ?? null,
            m.sourceItemId ?? null,
            latestMeta?.sourceRevision ?? null,
            latestMeta?.contentHash ?? "",
          );
        for (const v of m.versions) {
          this.store.db.sqlite
            .prepare(
              `INSERT INTO artifact_version (
                 artifact_id, version, created_at, created_by, provenance_json, size_bytes
               ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              m.id,
              v.version,
              v.createdAt,
              v.createdBy,
              JSON.stringify(v.provenance),
              v.sizeBytes,
            );
        }
      }
    });

    return manifests.length;
  }

  // SECURITY: Reads the Canvas item server-side from run_event/BlobStore; never trusts client payloads.
  saveFromCanvas(req: SaveArtifactRequest & { userId: string }): SaveArtifactResponse {
    this.store.assertSessionOwner(req.sessionId, req.userId);
    const canvasItem = this.store.history.getSessionCanvasItem(
      req.sessionId,
      req.itemId,
      req.revision,
    );
    if (!canvasItem) {
      throw new NangoError(
        "NOT_FOUND",
        `Canvas item '${req.itemId}' at revision ${req.revision} not found.`,
      );
    }

    // For a Canvas codeflow card, snapshot its latest rendered result blocks (not the draft source code).
    let effectiveBlocks = canvasItem.blocks;
    if (canvasItem.blocks.length === 1 && canvasItem.blocks[0]?.kind === "codeflow") {
      const cfPayload = canvasItem.blocks[0].payload as { blocks?: CanvasBlock[] } | undefined;
      if (!cfPayload?.blocks || cfPayload.blocks.length === 0) {
        throw new NangoError(
          "INVALID_STATE",
          "Run the codeflow first before saving its result as an Artifact.",
        );
      }
      effectiveBlocks = cfPayload.blocks;
    }
    const effectiveItem = { ...canvasItem, blocks: effectiveBlocks };

    const existingRow = this.store.db.sqlite
      .prepare(`SELECT * FROM artifact WHERE source_session_id = ? AND source_item_id = ? LIMIT 1`)
      .get(req.sessionId, req.itemId) as Record<string, unknown> | undefined;

    if (existingRow) {
      const existing = mapSummaryRow(existingRow);
      if (existing.sourceRevision === req.revision) {
        return { artifact: existing, version: existing.latestVersion, created: false };
      }
      return this.appendVersion(existing, effectiveItem, req.userId, req.title);
    }

    const folder = normalizeFolder(req.folder);
    const title = (req.title?.trim() || canvasItem.title || "Untitled").slice(0, 200);
    return this.createNewArtifact({
      folder,
      title,
      userId: req.userId,
      blocks: effectiveBlocks,
      provenance: canvasItem.provenance,
      sourceSessionId: req.sessionId,
      sourceItemId: req.itemId,
      sourceRevision: canvasItem.revision,
    });
  }

  saveFromBlocks(opts: {
    userId: string;
    title: string;
    folder?: string;
    blocks: readonly CanvasBlock[];
    runId: string;
  }): SaveArtifactResponse {
    if (opts.blocks.length === 0) {
      throw new NangoError("INVALID_STATE", "Cannot save an empty snapshot as an Artifact.");
    }
    return this.createNewArtifact({
      folder: normalizeFolder(opts.folder),
      title: (opts.title.trim() || "Untitled").slice(0, 200),
      userId: opts.userId,
      blocks: opts.blocks,
      provenance: {
        sessionId: "codeflow",
        taskId: "codeflow",
        runId: opts.runId,
      },
    });
  }

  private createNewArtifact(opts: {
    folder: string;
    title: string;
    userId: string;
    blocks: readonly CanvasBlock[];
    provenance: ArtifactSnapshot["provenance"];
    sourceSessionId?: string;
    sourceItemId?: string;
    sourceRevision?: number;
  }): SaveArtifactResponse {
    const slug = this.pickUniqueSlug(opts.folder, opts.title);
    const id = createId("art");
    const dir = this.bundleDir(opts.folder, slug);
    mkdirSync(join(dir, "versions"), { recursive: true });

    const blocks = this.materializeBlocks(id, dir, opts.blocks);
    const now = new Date().toISOString();
    const snapshot: ArtifactSnapshot = {
      version: 1,
      title: opts.title,
      blocks,
      createdAt: now,
      createdBy: opts.userId,
      provenance: opts.provenance,
    };
    const snapshotJson = JSON.stringify(snapshot, null, 2);
    const sizeBytes = Buffer.byteLength(snapshotJson, "utf8");
    const contentHash = createHash("sha256").update(snapshotJson).digest("hex");

    const versionMeta: ArtifactVersionMeta = {
      version: 1,
      createdAt: now,
      createdBy: opts.userId,
      ...(opts.sourceRevision !== undefined ? { sourceRevision: opts.sourceRevision } : {}),
      provenance: opts.provenance,
      sizeBytes,
      contentHash,
    };
    const manifest: ArtifactManifest = {
      id,
      folder: opts.folder,
      slug,
      title: opts.title,
      kind: deriveArtifactKind(blocks),
      blockKinds: blocks.map((b) => b.kind),
      latestVersion: 1,
      createdBy: opts.userId,
      createdAt: now,
      updatedAt: now,
      ...(opts.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {}),
      ...(opts.sourceItemId ? { sourceItemId: opts.sourceItemId } : {}),
      versions: [versionMeta],
    };

    writeAtomicFile(join(dir, "versions", "v1.json"), snapshotJson);
    writeAtomicFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    this.indexManifest(manifest);

    return {
      artifact: {
        id,
        folder: opts.folder,
        slug,
        title: opts.title,
        kind: manifest.kind,
        latestVersion: 1,
        createdBy: opts.userId,
        updatedAt: now,
        sourceSessionId: opts.sourceSessionId ?? null,
        sourceItemId: opts.sourceItemId ?? null,
        sourceRevision: opts.sourceRevision ?? null,
        contentHash,
      },
      version: 1,
      created: true,
    };
  }

  private appendVersion(
    existing: ArtifactSummaryDto,
    canvasItem: {
      title: string;
      revision: number;
      blocks: CanvasBlock[];
      provenance: ArtifactSnapshot["provenance"];
    },
    userId: string,
    titleOverride?: string,
  ): SaveArtifactResponse {
    const dir = this.bundleDir(existing.folder, existing.slug);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new NangoError("NOT_FOUND", `Artifact manifest missing for '${existing.id}'.`);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ArtifactManifest;
    const nextVersion = manifest.latestVersion + 1;
    const title = (titleOverride?.trim() || canvasItem.title || manifest.title).slice(0, 200);
    const blocks = this.materializeBlocks(manifest.id, dir, canvasItem.blocks);
    const now = new Date().toISOString();

    const snapshot: ArtifactSnapshot = {
      version: nextVersion,
      title,
      blocks,
      createdAt: now,
      createdBy: userId,
      provenance: canvasItem.provenance,
    };
    const snapshotJson = JSON.stringify(snapshot, null, 2);
    const sizeBytes = Buffer.byteLength(snapshotJson, "utf8");
    const contentHash = createHash("sha256").update(snapshotJson).digest("hex");

    const nextManifest: ArtifactManifest = {
      ...manifest,
      title,
      kind: deriveArtifactKind(blocks),
      blockKinds: blocks.map((b) => b.kind),
      latestVersion: nextVersion,
      updatedAt: now,
      versions: [
        ...manifest.versions,
        {
          version: nextVersion,
          createdAt: now,
          createdBy: userId,
          sourceRevision: canvasItem.revision,
          provenance: canvasItem.provenance,
          sizeBytes,
          contentHash,
        },
      ],
    };

    writeAtomicFile(join(dir, "versions", `v${nextVersion}.json`), snapshotJson);
    writeAtomicFile(manifestPath, JSON.stringify(nextManifest, null, 2));
    this.indexManifest(nextManifest);

    return {
      artifact: {
        ...existing,
        title,
        kind: nextManifest.kind,
        latestVersion: nextVersion,
        updatedAt: now,
        sourceRevision: canvasItem.revision,
        contentHash,
      },
      version: nextVersion,
      created: false,
    };
  }

  list(filter?: {
    folder?: string;
    query?: string;
    kind?: ArtifactKind;
    sessionId?: string;
  }): ArtifactSummaryDto[] {
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.folder) {
      conds.push("folder = ?");
      args.push(filter.folder);
    }
    if (filter?.kind) {
      conds.push("kind = ?");
      args.push(filter.kind);
    }
    if (filter?.sessionId) {
      conds.push("source_session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter?.query?.trim()) {
      conds.push("(title LIKE ? OR folder LIKE ? OR slug LIKE ?)");
      const pattern = `%${filter.query.trim()}%`;
      args.push(pattern, pattern, pattern);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.store.db.sqlite
      .prepare(`SELECT * FROM artifact ${where} ORDER BY updated_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapSummaryRow);
  }

  listFolders(): string[] {
    const rows = this.store.db.sqlite
      .prepare("SELECT DISTINCT folder FROM artifact ORDER BY folder ASC")
      .all() as Array<{ folder: string }>;
    return rows.map((r) => r.folder);
  }

  listSavedForSession(sessionId: string): Record<string, SavedCanvasArtifactRef> {
    const rows = this.store.db.sqlite
      .prepare(
        `SELECT id, source_item_id, latest_version, source_revision
         FROM artifact WHERE source_session_id = ? AND source_item_id IS NOT NULL`,
      )
      .all(sessionId) as Array<{
      id: string;
      source_item_id: string;
      latest_version: number;
      source_revision: number | null;
    }>;
    const map: Record<string, SavedCanvasArtifactRef> = {};
    for (const r of rows) {
      map[r.source_item_id] = {
        artifactId: r.id,
        version: Number(r.latest_version),
        sourceRevision: Number(r.source_revision ?? 1),
      };
    }
    return map;
  }

  get(id: string, version?: number): ArtifactDetailDto | null {
    const row = this.store.db.sqlite
      .prepare("SELECT folder, slug, latest_version FROM artifact WHERE id = ?")
      .get(id) as { folder: string; slug: string; latest_version: number } | undefined;
    if (!row) return null;
    const dir = this.bundleDir(row.folder, row.slug);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ArtifactManifest;
    const targetVersion = version ?? manifest.latestVersion;
    const versionPath = join(dir, "versions", `v${targetVersion}.json`);
    if (!existsSync(versionPath)) return null;
    const snapshot = JSON.parse(readFileSync(versionPath, "utf8")) as ArtifactSnapshot;
    return { manifest, snapshot };
  }

  readAsset(id: string, filename: string): { bytes: Buffer; mimeType: string } | null {
    if (!SAFE_ASSET_RE.test(filename)) return null;
    const row = this.store.db.sqlite
      .prepare("SELECT folder, slug FROM artifact WHERE id = ?")
      .get(id) as { folder: string; slug: string } | undefined;
    if (!row) return null;
    const abs = join(this.bundleDir(row.folder, row.slug), "assets", filename);
    if (!existsSync(abs)) return null;
    const ext = filename.split(".").pop()?.toLowerCase() ?? "png";
    return {
      bytes: readFileSync(abs),
      mimeType: IMAGE_MIME_BY_EXT[`.${ext}`] ?? "application/octet-stream",
    };
  }

  delete(id: string): boolean {
    const row = this.store.db.sqlite
      .prepare("SELECT folder, slug FROM artifact WHERE id = ?")
      .get(id) as { folder: string; slug: string } | undefined;
    if (!row) return false;
    const dir = this.bundleDir(row.folder, row.slug);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    this.store.db.tx(() => {
      this.store.db.sqlite.prepare("DELETE FROM artifact_share WHERE artifact_id = ?").run(id);
      this.store.db.sqlite.prepare("DELETE FROM artifact WHERE id = ?").run(id);
    });
    return true;
  }

  createShare(opts: {
    artifactId: string;
    version: number;
    ttlSec: ArtifactShareTtlSec;
    userId: string;
    now?: Date;
  }): { share: ArtifactShareDto; token: string } {
    const detail = this.get(opts.artifactId, opts.version);
    if (!detail) {
      throw new NangoError(
        "NOT_FOUND",
        `Artifact '${opts.artifactId}' v${opts.version} not found.`,
      );
    }
    const now = opts.now ?? new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + opts.ttlSec * 1000).toISOString();
    const id = createId("shr");
    // SECURITY: 192-bit CSPRNG capability token; only SHA-256 hash is stored in SQLite.
    const token = randomBytes(24).toString("base64url");
    const tokenHash = hashShareToken(token);
    const tokenPrefix = token.slice(0, 6);

    this.store.db.sqlite
      .prepare(
        `INSERT INTO artifact_share (
           id, token_hash, token_prefix, artifact_id, version, created_by, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tokenHash,
        tokenPrefix,
        opts.artifactId,
        opts.version,
        opts.userId,
        createdAt,
        expiresAt,
      );

    return {
      token,
      share: {
        id,
        artifactId: opts.artifactId,
        version: opts.version,
        tokenPrefix,
        createdBy: opts.userId,
        createdAt,
        expiresAt,
        viewCount: 0,
        lastViewedAt: null,
      },
    };
  }

  listShares(artifactId: string, now = new Date()): ArtifactShareDto[] {
    const rows = this.store.db.sqlite
      .prepare(
        `SELECT * FROM artifact_share
         WHERE artifact_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(artifactId, now.toISOString()) as Array<Record<string, unknown>>;
    return rows.map(mapShareRow);
  }

  revokeShare(shareId: string, now = new Date()): boolean {
    const res = this.store.db.sqlite
      .prepare("UPDATE artifact_share SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now.toISOString(), shareId);
    return Number(res.changes) > 0;
  }

  private findActiveShare(rawToken: string, now = new Date()): ArtifactShareDto | null {
    if (!SAFE_SHARE_TOKEN_RE.test(rawToken)) return null;
    const row = this.store.db.sqlite
      .prepare(
        `SELECT * FROM artifact_share
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
         LIMIT 1`,
      )
      .get(hashShareToken(rawToken), now.toISOString()) as Record<string, unknown> | undefined;
    return row ? mapShareRow(row) : null;
  }

  resolveShare(
    rawToken: string,
    opts?: { countView?: boolean; now?: Date },
  ): SharedArtifactDto | null {
    const now = opts?.now ?? new Date();
    const share = this.findActiveShare(rawToken, now);
    if (!share) return null;
    const detail = this.get(share.artifactId, share.version);
    if (!detail) return null;

    if (opts?.countView !== false) {
      this.store.db.sqlite
        .prepare(
          "UPDATE artifact_share SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?",
        )
        .run(now.toISOString(), share.id);
    }

    return {
      title: detail.snapshot.title,
      version: detail.snapshot.version,
      createdAt: detail.snapshot.createdAt,
      expiresAt: share.expiresAt,
      blocks: rewriteShareAssetUrls(detail.snapshot.blocks, share.artifactId, rawToken),
    };
  }

  readSharedAsset(
    rawToken: string,
    filename: string,
    now = new Date(),
  ): { bytes: Buffer; mimeType: string } | null {
    const share = this.findActiveShare(rawToken, now);
    if (!share) return null;
    return this.readAsset(share.artifactId, filename);
  }
}
