import type { BlobRef, RunEventRecord, SessionRecord, TaskRecord } from "@nango/shared";
import type { KernelDb } from "../db/client.js";
import { mapRunEvent } from "../db/schema.js";

export interface SessionHistoryHost {
  assertSessionOwner(sessionId: string, userId: string): SessionRecord;
  getSessionOrThrow(sessionId: string): SessionRecord;
  listTasks(filter?: { sessionId?: string }): TaskRecord[];
  listTaskEvents(taskId: string): RunEventRecord[];
  listSessionEvents(sessionId: string): Array<RunEventRecord & { taskId: string }>;
}

export class SessionHistoryStore {
  private readonly db: KernelDb;
  private readonly host: SessionHistoryHost;

  constructor(db: KernelDb, host: SessionHistoryHost) {
    this.db = db;
    this.host = host;
  }

  // SECURITY: Verify that a BlobStore path was produced by a tool.result owned by this userId.
  hasUserBlobRef(userId: string, blobPath: string): boolean {
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 AS found FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         JOIN session s ON s.id = t.session_id
         WHERE s.user_id = ?
           AND re.event_type = 'tool.result'
           AND (
             json_extract(re.payload_json, '$.result.blobRef') = ?
             OR json_extract(re.payload_json, '$.result.__blobRef.path') = ?
             OR json_extract(re.payload_json, '$.blobRef.path') = ?
           )
         LIMIT 1`,
      )
      .get(userId, blobPath, blobPath, blobPath);
    return Boolean(row);
  }

  listSessionEventsForReplay(
    sessionId: string,
    afterEventId?: string | null,
  ): Array<RunEventRecord & { taskId: string }> {
    const rows = afterEventId
      ? (this.db.sqlite
          .prepare(
            `SELECT re.*, r.task_id FROM run_event re
             JOIN run r ON r.id = re.run_id
             JOIN task t ON t.id = r.task_id
             WHERE t.session_id = ?
               AND re.event_type != 'step.messages'
               AND re.rowid > COALESCE((SELECT rowid FROM run_event WHERE id = ?), 0)
             ORDER BY re.rowid ASC`,
          )
          .all(sessionId, afterEventId) as Array<Record<string, unknown>>)
      : (this.db.sqlite
          .prepare(
            `SELECT re.*, r.task_id FROM run_event re
             JOIN run r ON r.id = re.run_id
             JOIN task t ON t.id = r.task_id
             WHERE t.session_id = ?
               AND re.event_type != 'step.messages'
             ORDER BY re.rowid ASC`,
          )
          .all(sessionId) as Array<Record<string, unknown>>);
    return rows.map((row) => ({ ...mapRunEvent(row), taskId: row.task_id as string }));
  }

  getLastSessionEventId(sessionId: string): string | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT re.id FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         WHERE t.session_id = ? AND re.event_type != 'step.messages'
         ORDER BY re.rowid DESC LIMIT 1`,
      )
      .get(sessionId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  searchSessionMessages(opts: {
    userId: string;
    query?: string;
    fromIso?: string;
    toIso?: string;
    excludeSessionId?: string;
    limit?: number;
  }): Array<{
    sessionId: string;
    sessionTitle: string | null;
    agentId: string;
    eventId: string;
    role: string;
    createdAt: string;
    snippet: string;
  }> {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
    const tokens = (opts.query ?? "")
      .trim()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    if (tokens.length === 0) {
      const msgConds: string[] = ["f.user_id = ?"];
      const args: Array<string | number> = [opts.userId];
      if (opts.excludeSessionId) {
        msgConds.push("f.session_id != ?");
        args.push(opts.excludeSessionId);
      }
      if (opts.fromIso) {
        msgConds.push("f.created_at >= ?");
        args.push(opts.fromIso);
      }
      if (opts.toIso) {
        msgConds.push("f.created_at < ?");
        args.push(opts.toIso);
      }
      args.push(limit);
      const rows = this.db.sqlite
        .prepare(
          `SELECT f.session_id, s.title AS session_title, s.active_agent_id AS agent_id,
                  f.event_id, f.role, f.created_at, f.text
           FROM session_message_fts f
           JOIN session s ON s.id = f.session_id
           WHERE ${msgConds.join(" AND ")}
           GROUP BY f.session_id
           HAVING f.created_at = MAX(f.created_at)
           ORDER BY f.created_at DESC
           LIMIT ?`,
        )
        .all(...args) as Array<Record<string, unknown>>;
      return rows.map((r) => {
        const full = String(r.text ?? "")
          .replace(/\s+/g, " ")
          .trim();
        return {
          sessionId: String(r.session_id),
          sessionTitle: (r.session_title as string | null) ?? null,
          agentId: String(r.agent_id),
          eventId: String(r.event_id ?? ""),
          role: String(r.role ?? "user"),
          createdAt: String(r.created_at),
          snippet: full.length > 180 ? `${full.slice(0, 180)}…` : full,
        };
      });
    }

    const ftsTokens = tokens.filter((t) => t.length >= 3);
    const shortTokens = tokens.filter((t) => t.length < 3);

    const conds: string[] = ["f.user_id = ?"];
    const args: Array<string | number> = [opts.userId];
    if (opts.excludeSessionId) {
      conds.push("f.session_id != ?");
      args.push(opts.excludeSessionId);
    }
    if (opts.fromIso) {
      conds.push("f.created_at >= ?");
      args.push(opts.fromIso);
    }
    if (opts.toIso) {
      conds.push("f.created_at < ?");
      args.push(opts.toIso);
    }
    if (ftsTokens.length > 0) {
      const ftsQuery = ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
      conds.push("session_message_fts MATCH ?");
      args.push(ftsQuery);
    }
    for (const st of shortTokens) {
      const escaped = st.replace(/[\\%_]/g, "\\$&");
      conds.push("lower(f.text) LIKE lower(?) ESCAPE '\\'");
      args.push(`%${escaped}%`);
    }

    const orderBy =
      ftsTokens.length > 0 ? "bm25(session_message_fts), f.created_at DESC" : "f.created_at DESC";
    args.push(limit);

    const rows = this.db.sqlite
      .prepare(
        `SELECT f.event_id, f.session_id, f.role, f.created_at, f.text,
                s.title AS session_title, s.active_agent_id AS agent_id
         FROM session_message_fts f
         JOIN session s ON s.id = f.session_id
         WHERE ${conds.join(" AND ")}
         ORDER BY ${orderBy}
         LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    const firstToken = tokens[0]!.toLowerCase();
    return rows.map((r) => {
      const full = String(r.text ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const idx = full.toLowerCase().indexOf(firstToken);
      let snippet: string;
      if (full.length <= 180) {
        snippet = full;
      } else if (idx >= 0) {
        const start = Math.max(0, idx - 60);
        const end = Math.min(full.length, start + 180);
        snippet = `${start > 0 ? "…" : ""}${full.slice(start, end)}${end < full.length ? "…" : ""}`;
      } else {
        snippet = `${full.slice(0, 180)}…`;
      }
      return {
        sessionId: String(r.session_id),
        sessionTitle: (r.session_title as string | null) ?? null,
        agentId: String(r.agent_id),
        eventId: String(r.event_id),
        role: String(r.role),
        createdAt: String(r.created_at),
        snippet,
      };
    });
  }

  getSessionMessageContext(opts: {
    userId: string;
    sessionId: string;
    eventId?: string;
    window?: number;
  }): {
    sessionId: string;
    title: string | null;
    agentId: string;
    messages: Array<{ eventId: string; role: string; text: string; createdAt: string }>;
  } {
    const session = this.host.assertSessionOwner(opts.sessionId, opts.userId);
    const allEvents = this.host.listSessionEvents(session.id);
    const msgs: Array<{ eventId: string; role: string; text: string; createdAt: string }> = [];
    for (const ev of allEvents) {
      if (ev.eventType !== "text.message" || !ev.payload || typeof ev.payload !== "object")
        continue;
      const p = ev.payload as { role?: unknown; text?: unknown };
      if ((p.role === "user" || p.role === "assistant") && typeof p.text === "string") {
        const text = p.text.length > 2_000 ? `${p.text.slice(0, 2_000)}…` : p.text;
        msgs.push({ eventId: ev.id, role: p.role, text, createdAt: ev.createdAt });
      }
    }
    const win = Math.max(1, Math.min(10, opts.window ?? 3));
    let sliced = msgs;
    if (opts.eventId) {
      const idx = msgs.findIndex((m) => m.eventId === opts.eventId);
      if (idx >= 0) {
        sliced = msgs.slice(Math.max(0, idx - win), Math.min(msgs.length, idx + win + 1));
      } else {
        sliced = msgs.slice(-(win * 2));
      }
    } else {
      sliced = msgs.slice(-(win * 2));
    }
    return {
      sessionId: session.id,
      title: session.title,
      agentId: session.activeAgentId,
      messages: sliced,
    };
  }

  rebuildSessionSearchIndex(): number {
    this.db.tx(() => {
      this.db.sqlite.exec(`DELETE FROM session_message_fts;`);
      this.db.sqlite.exec(`
        INSERT INTO session_message_fts (event_id, session_id, user_id, role, created_at, text)
        SELECT
          e.id,
          t.session_id,
          s.user_id,
          json_extract(e.payload_json, '$.role'),
          e.created_at,
          json_extract(e.payload_json, '$.text')
        FROM run_event e
        JOIN run r ON r.id = e.run_id
        JOIN task t ON t.id = r.task_id
        JOIN session s ON s.id = t.session_id
        WHERE e.event_type = 'text.message'
          AND json_extract(e.payload_json, '$.role') IN ('user', 'assistant')
          AND length(trim(COALESCE(json_extract(e.payload_json, '$.text'), ''))) > 0;
      `);
    });
    const row = this.db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM session_message_fts`).get() as {
      cnt: number;
    };
    return row.cnt;
  }

  exportSessionMarkdown(sessionId: string): string {
    const session = this.host.getSessionOrThrow(sessionId);
    const tasks = this.host.listTasks({ sessionId });
    const lines = [
      `# Session ${session.id}`,
      "",
      `- Active agent: \`${session.activeAgentId}\``,
      `- State: \`${session.state}\``,
      "",
    ];
    for (const t of tasks) {
      lines.push(`## Task: ${t.title} (\`${t.status}\`)`, "", `> ${t.goal}`, "");
      const events = this.host.listTaskEvents(t.id);
      for (const e of events) {
        const p = e.payload as Record<string, unknown>;
        if (e.eventType === "text.message") {
          lines.push(`**${String(p.role)}**: ${String(p.text)}`, "");
        } else if (e.eventType === "tool.call") {
          lines.push(`- Tool call \`${String(p.toolName)}\`: \`${JSON.stringify(p.args)}\``);
        } else if (e.eventType === "tool.result") {
          const ref = p.blobRef as BlobRef | undefined;
          const summary = ref ? `${ref.preview} (blob: ${ref.path})` : JSON.stringify(p.result);
          lines.push(`- Tool result \`${String(p.toolName)}\`: \`${summary}\``);
        }
      }
      if (t.outcomeSummary) lines.push("", `**Summary**: ${t.outcomeSummary}`, "");
    }
    return lines.join("\n");
  }
}
