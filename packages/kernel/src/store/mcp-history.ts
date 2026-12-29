import { DEFAULT_USER_ID, NangoError, createId, type BlobRef } from "@nango/shared";
import type { BlobStore } from "../db/blobs.js";
import type { KernelDb } from "../db/client.js";

export interface McpToolHistoryEntry {
  id: string;
  serverId: string;
  toolName: string;
  args: unknown;
  result: unknown;
  isError: boolean;
  durationMs: number;
  pinned: boolean;
  createdAt: string;
}

export class McpHistoryStore {
  private readonly db: KernelDb;
  private readonly blobs: BlobStore;

  constructor(db: KernelDb, blobs: BlobStore) {
    this.db = db;
    this.blobs = blobs;
  }

  saveMcpToolHistory(input: {
    userId?: string;
    serverId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    isError?: boolean;
    durationMs?: number;
    maxUnpinned?: number;
  }): McpToolHistoryEntry {
    const userId = input.userId ?? DEFAULT_USER_ID;
    const id = createId("mth");
    const now = new Date().toISOString();
    const maxUnpinned = input.maxUnpinned ?? 30;
    const ext = this.blobs.maybeExternalize(input.result);
    const storedResult = ext.blobRef ? { blobRef: ext.blobRef } : input.result;

    this.db.tx(() => {
      this.db.sqlite
        .prepare(
          `INSERT INTO mcp_tool_history (id, user_id, server_id, tool_name, args_json, result_json, is_error, duration_ms, pinned, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          id,
          userId,
          input.serverId,
          input.toolName,
          JSON.stringify(input.args ?? {}),
          JSON.stringify(storedResult ?? null),
          input.isError ? 1 : 0,
          Math.max(0, Math.round(input.durationMs ?? 0)),
          now,
        );
      this.db.sqlite
        .prepare(
          `DELETE FROM mcp_tool_history
           WHERE id IN (
             SELECT id FROM mcp_tool_history
             WHERE user_id = ? AND server_id = ? AND tool_name = ? AND pinned = 0
             ORDER BY created_at DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(userId, input.serverId, input.toolName, maxUnpinned);
    });

    return {
      id,
      serverId: input.serverId,
      toolName: input.toolName,
      args: input.args ?? {},
      result: input.result,
      isError: Boolean(input.isError),
      durationMs: Math.max(0, Math.round(input.durationMs ?? 0)),
      pinned: false,
      createdAt: now,
    };
  }

  listMcpToolHistory(filter: {
    userId?: string;
    serverId: string;
    toolName: string;
  }): McpToolHistoryEntry[] {
    const userId = filter.userId ?? DEFAULT_USER_ID;
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM mcp_tool_history
         WHERE user_id = ? AND server_id = ? AND tool_name = ?
         ORDER BY pinned DESC, created_at DESC`,
      )
      .all(userId, filter.serverId, filter.toolName) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      let result: unknown = r.result_json ? JSON.parse(r.result_json as string) : null;
      if (result && typeof result === "object" && "blobRef" in result) {
        const ref = (result as { blobRef: BlobRef }).blobRef;
        try {
          const text = this.blobs.readText(ref);
          result = ref.contentType === "application/json" ? JSON.parse(text) : text;
        } catch {
          result = ref.preview;
        }
      }
      return {
        id: r.id as string,
        serverId: r.server_id as string,
        toolName: r.tool_name as string,
        args: JSON.parse(r.args_json as string),
        result,
        isError: Boolean(r.is_error),
        durationMs: Number(r.duration_ms ?? 0),
        pinned: Boolean(r.pinned),
        createdAt: r.created_at as string,
      };
    });
  }

  toggleMcpToolHistoryPin(id: string, userId = DEFAULT_USER_ID): { id: string; pinned: boolean } {
    const row = this.db.sqlite
      .prepare(`SELECT id, pinned FROM mcp_tool_history WHERE id = ? AND user_id = ?`)
      .get(id, userId) as { id: string; pinned: number } | undefined;
    if (!row) throw new NangoError("NOT_FOUND", `History entry not found: ${id}`);
    const next = row.pinned ? 0 : 1;
    this.db.sqlite.prepare(`UPDATE mcp_tool_history SET pinned = ? WHERE id = ?`).run(next, id);
    return { id, pinned: Boolean(next) };
  }

  deleteMcpToolHistory(id: string, userId = DEFAULT_USER_ID): void {
    const res = this.db.sqlite
      .prepare(`DELETE FROM mcp_tool_history WHERE id = ? AND user_id = ?`)
      .run(id, userId);
    if (res.changes === 0) throw new NangoError("NOT_FOUND", `History entry not found: ${id}`);
  }

  updateMcpToolHistoryResult(
    id: string,
    userId: string,
    patch: { result: unknown; isError?: boolean; durationMs: number },
  ): void {
    const ext = this.blobs.maybeExternalize(patch.result);
    const storedResult = ext.blobRef ? { blobRef: ext.blobRef } : patch.result;
    const res = this.db.sqlite
      .prepare(
        `UPDATE mcp_tool_history SET result_json = ?, is_error = ?, duration_ms = ? WHERE id = ? AND user_id = ?`,
      )
      .run(
        JSON.stringify(storedResult ?? null),
        patch.isError ? 1 : 0,
        Math.max(0, Math.round(patch.durationMs)),
        id,
        userId,
      );
    if (res.changes === 0) throw new NangoError("NOT_FOUND", `History entry not found: ${id}`);
  }
}
