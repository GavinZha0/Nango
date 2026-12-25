// Zero-dependency SQLite FTS5 (BM25) local tool index for Smart Mode (search_tools / call_tool).
import { DatabaseSync } from "node:sqlite";
import type { ToolDefinition } from "@nango/shared";

export interface IndexedToolEntry {
  serverId: string;
  serverGroup?: string;
  def: ToolDefinition;
}

export class LocalToolIndex {
  private readonly db: DatabaseSync;
  private readonly entries = new Map<string, IndexedToolEntry>();

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(`
      CREATE VIRTUAL TABLE tools_fts USING fts5(
        name,
        server_id,
        server_group,
        description,
        params
      );
    `);
  }

  rebuild(items: readonly IndexedToolEntry[]): void {
    this.entries.clear();
    this.db.exec("DELETE FROM tools_fts;");
    const stmt = this.db.prepare(
      "INSERT INTO tools_fts (name, server_id, server_group, description, params) VALUES (?, ?, ?, ?, ?)",
    );
    for (const item of items) {
      this.entries.set(item.def.name, item);
      const props = (item.def.inputSchema as { properties?: Record<string, unknown> })?.properties;
      const paramNames = props ? Object.keys(props).join(" ") : "";
      stmt.run(
        item.def.name,
        item.serverId,
        item.serverGroup ?? "",
        item.def.description,
        paramNames,
      );
    }
  }

  upsertServer(serverId: string, items: readonly IndexedToolEntry[]): void {
    this.removeServer(serverId);
    const stmt = this.db.prepare(
      "INSERT INTO tools_fts (name, server_id, server_group, description, params) VALUES (?, ?, ?, ?, ?)",
    );
    for (const item of items) {
      this.entries.set(item.def.name, item);
      const props = (item.def.inputSchema as { properties?: Record<string, unknown> })?.properties;
      const paramNames = props ? Object.keys(props).join(" ") : "";
      stmt.run(
        item.def.name,
        item.serverId,
        item.serverGroup ?? "",
        item.def.description,
        paramNames,
      );
    }
  }

  removeServer(serverId: string): void {
    for (const [name, entry] of this.entries) {
      if (entry.serverId === serverId) this.entries.delete(name);
    }
    this.db.prepare("DELETE FROM tools_fts WHERE server_id = ?").run(serverId);
  }

  search(query: string, allowedNames?: ReadonlySet<string>, limit = 8): ToolDefinition[] {
    const tokens = query
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, ""))
      .filter(Boolean);

    if (tokens.length === 0) {
      return [...this.entries.values()]
        .filter((e) => !allowedNames || allowedNames.has(e.def.name))
        .slice(0, limit)
        .map((e) => e.def);
    }

    const ftsQuery = tokens.map((t) => `${t}*`).join(" OR ");
    const rows = this.db
      .prepare(
        "SELECT name FROM tools_fts WHERE tools_fts MATCH ? ORDER BY bm25(tools_fts) LIMIT ?",
      )
      .all(ftsQuery, limit * 3) as Array<{ name: string }>;

    const matched: ToolDefinition[] = [];
    for (const r of rows) {
      if (allowedNames && !allowedNames.has(r.name)) continue;
      const entry = this.entries.get(r.name);
      if (entry) matched.push(entry.def);
      if (matched.length >= limit) break;
    }

    // Fallback substring match when FTS5 tokenization misses camelCase / CJK substrings.
    if (matched.length === 0) {
      const lower = query.toLowerCase();
      for (const entry of this.entries.values()) {
        if (allowedNames && !allowedNames.has(entry.def.name)) continue;
        const hay =
          `${entry.def.name} ${entry.def.description} ${entry.serverId} ${entry.serverGroup ?? ""}`.toLowerCase();
        if (hay.includes(lower)) {
          matched.push(entry.def);
          if (matched.length >= limit) break;
        }
      }
    }

    return matched;
  }

  get(name: string): IndexedToolEntry | undefined {
    return this.entries.get(name);
  }

  close(): void {
    this.db.close();
  }
}
