// Session-scoped registry promoting sandbox raw outputs into BlobStore / ParquetSlotCache handles.
import type { ParquetSlotCache } from "@nango/domain-datasource";
import type { SandboxRawOutput } from "@nango/domain-sandbox";
import type { BlobStore, KernelStore } from "@nango/kernel";
import {
  DEFAULT_USER_ID,
  createId,
  type SandboxOutputRef,
  type ToolExecContext,
} from "@nango/shared";

const MAX_CACHED_REFS = 2000;

interface ScopedOutputEntry {
  sessionId: string;
  userId: string;
  ref: SandboxOutputRef;
}

export interface SandboxOutputRegistryOptions {
  store: KernelStore;
  blobs: BlobStore;
  parquetCache?: ParquetSlotCache;
}

export class SandboxOutputRegistry {
  private readonly store: KernelStore;
  private readonly blobs: BlobStore;
  private readonly parquetCache?: ParquetSlotCache;
  private readonly byRef = new Map<string, ScopedOutputEntry>();

  constructor(opts: SandboxOutputRegistryOptions) {
    this.store = opts.store;
    this.blobs = opts.blobs;
    this.parquetCache = opts.parquetCache;
  }

  private remember(sessionId: string, userId: string, ref: SandboxOutputRef): void {
    if (this.byRef.size >= MAX_CACHED_REFS) {
      const oldest = this.byRef.keys().next().value;
      if (oldest) this.byRef.delete(oldest);
    }
    this.byRef.set(ref.ref, { sessionId, userId, ref });
  }

  async promoteOutputs(
    rawOutputs: readonly SandboxRawOutput[],
    ctx: ToolExecContext,
  ): Promise<SandboxOutputRef[]> {
    const userId = ctx.userId ?? DEFAULT_USER_ID;
    const promoted: SandboxOutputRef[] = [];

    for (const raw of rawOutputs) {
      const bytes = Buffer.from(raw.base64, "base64");
      const refId = createId("out");

      if (raw.kind === "image") {
        const mimeType = raw.mimeType || "image/webp";
        const { blobRef } = this.blobs.maybeExternalize(new Uint8Array(bytes), mimeType);
        if (!blobRef) continue;
        const entry: SandboxOutputRef = {
          ref: refId,
          kind: "image",
          ...(raw.title ? { title: raw.title } : {}),
          mimeType,
          sizeBytes: bytes.byteLength,
          blobPath: blobRef.path.replace(/\\/g, "/"),
        };
        this.remember(ctx.sessionId, userId, entry);
        promoted.push(entry);
        continue;
      }

      if (raw.kind === "plotly" || raw.kind === "echarts") {
        const { blobRef } = this.blobs.maybeExternalize(new Uint8Array(bytes), "application/json");
        if (!blobRef) continue;
        const entry: SandboxOutputRef = {
          ref: refId,
          kind: raw.kind,
          ...(raw.title ? { title: raw.title } : {}),
          mimeType: "application/json",
          sizeBytes: bytes.byteLength,
          blobPath: blobRef.path.replace(/\\/g, "/"),
          ...(raw.traceTypes?.length ? { traceTypes: raw.traceTypes } : {}),
        };
        this.remember(ctx.sessionId, userId, entry);
        promoted.push(entry);
        continue;
      }

      if (raw.kind === "table" && this.parquetCache) {
        const safeBase = (raw.name ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "_")
          .replace(/^[^a-z0-9]+/, "")
          .slice(0, 60);
        const datasetName = safeBase || `sbx_${refId.slice(-10).toLowerCase()}`;
        const meta = await this.parquetCache.writeParquetBufferSlot({
          userId,
          datasetName,
          parquetBytes: bytes,
          dataSourceId: "sandbox",
        });
        const entry: SandboxOutputRef = {
          ref: refId,
          kind: "table",
          ...(raw.title ? { title: raw.title } : {}),
          datasetName: meta.datasetName,
          rowCount: meta.totalRows,
          columns: meta.columns.map((c) => c.name),
          sizeBytes: bytes.byteLength,
        };
        this.remember(ctx.sessionId, userId, entry);
        promoted.push(entry);
      }
    }

    return promoted;
  }

  // SECURITY: Refs are strictly scoped to (sessionId, userId); cross-session/user refs are rejected.
  resolveRef(sessionId: string, userId: string, refId: string): SandboxOutputRef | null {
    const cached = this.byRef.get(refId);
    if (cached) {
      return cached.sessionId === sessionId && cached.userId === userId ? cached.ref : null;
    }

    // Fallback to persisted session tool.result events so refs survive daemon restart.
    const session = this.store.getSession(sessionId);
    if (!session || session.userId !== userId) return null;
    const events = this.store.listSessionEvents(sessionId);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.eventType !== "tool.result") continue;
      const p = ev.payload as { result?: unknown } | null;
      const res = p?.result as
        | { data?: { outputs?: SandboxOutputRef[] }; outputs?: SandboxOutputRef[] }
        | undefined;
      const outputs = res?.data?.outputs ?? res?.outputs;
      if (!Array.isArray(outputs)) continue;
      const found = outputs.find((o) => o && o.ref === refId);
      if (found) {
        this.remember(sessionId, userId, found);
        return found;
      }
    }
    return null;
  }
}
