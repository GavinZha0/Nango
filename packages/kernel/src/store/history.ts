import {
  createId,
  type BlobRef,
  type CanvasBlock,
  type CanvasItem,
  type CanvasUpsertPayload,
  type RunEventRecord,
  type SecurityCheckpointId,
  type SessionRecord,
  type TaskRecord,
} from "@nango/shared";
import type { BlobStore } from "../db/blobs.js";
import type { KernelDb } from "../db/client.js";
import { mapRunEvent } from "../db/schema.js";

export interface SecurityAuditEvent {
  id: string;
  createdAt: string;
  eventType: "policy.denied" | "interaction.requested" | "guardrail.hit";
  nodeId: SecurityCheckpointId;
  action: string;
  ruleOrGuard: string | null;
  toolName: string | null;
  summary: string;
  userId: string;
  sessionId: string;
  sessionTitle: string | null;
  taskId: string;
  agentId: string;
}

export interface ListSecurityEventsFilter {
  userId?: string;
  nodeId?: SecurityCheckpointId;
  action?: string;
  since?: string;
  limit?: number;
}

export interface SessionHistoryHost {
  blobs: BlobStore;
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

  // SECURITY: Verify that a BlobStore path was produced by a tool.result or canvas.upsert owned by this userId.
  hasUserBlobRef(userId: string, blobPath: string): boolean {
    const quoted = `%"${blobPath}"%`;
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 AS found FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         JOIN session s ON s.id = t.session_id
         WHERE s.user_id = ?
           AND re.event_type IN ('tool.result', 'canvas.upsert')
           AND (
             json_extract(re.payload_json, '$.result.blobRef') = ?
             OR json_extract(re.payload_json, '$.result.__blobRef.path') = ?
             OR json_extract(re.payload_json, '$.blobRef.path') = ?
             OR re.payload_json LIKE ?
           )
         LIMIT 1`,
      )
      .get(userId, blobPath, blobPath, blobPath, quoted);
    return Boolean(row);
  }

  private resolveCanvasBlocks(payload: CanvasUpsertPayload): CanvasBlock[] {
    if (Array.isArray(payload.blocks)) return payload.blocks;
    if (payload.blobRef) {
      const parsed = JSON.parse(this.host.blobs.readText(payload.blobRef)) as unknown;
      if (Array.isArray(parsed)) return parsed as CanvasBlock[];
    }
    return [];
  }

  // CONTRACT: Hydrate Canvas items from the latest canvas.upsert per itemId (preserving creation order).
  listSessionCanvasItems(sessionId: string): CanvasItem[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT re.payload_json, re.created_at FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         WHERE t.session_id = ? AND re.event_type = 'canvas.upsert'
         ORDER BY re.rowid ASC`,
      )
      .all(sessionId) as Array<{ payload_json: string; created_at: string }>;

    const byId = new Map<
      string,
      { payload: CanvasUpsertPayload; createdAt: string; updatedAt: string }
    >();
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as CanvasUpsertPayload;
      if (!payload || typeof payload.itemId !== "string") continue;
      const existing = byId.get(payload.itemId);
      byId.set(payload.itemId, {
        payload,
        createdAt: existing?.createdAt ?? row.created_at,
        updatedAt: row.created_at,
      });
    }

    const items: CanvasItem[] = [];
    for (const entry of byId.values()) {
      const { payload, createdAt, updatedAt } = entry;
      items.push({
        id: payload.itemId,
        title: payload.title,
        revision: payload.revision,
        blocks: this.resolveCanvasBlocks(payload),
        ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
        createdAt,
        updatedAt,
        provenance: payload.provenance,
      });
    }
    return items;
  }

  getSessionCanvasItem(sessionId: string, itemId: string, revision?: number): CanvasItem | null {
    const rows = this.db.sqlite
      .prepare(
        `SELECT re.payload_json, re.created_at FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         WHERE t.session_id = ?
           AND re.event_type = 'canvas.upsert'
           AND json_extract(re.payload_json, '$.itemId') = ?
         ORDER BY re.rowid ASC`,
      )
      .all(sessionId, itemId) as Array<{ payload_json: string; created_at: string }>;

    if (rows.length === 0) return null;
    const firstCreatedAt = rows[0]!.created_at;
    let matched: { payload: CanvasUpsertPayload; createdAt: string } | null = null;
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as CanvasUpsertPayload;
      if (revision === undefined || payload.revision === revision) {
        matched = { payload, createdAt: row.created_at };
      }
    }
    if (!matched) return null;
    return {
      id: matched.payload.itemId,
      title: matched.payload.title,
      revision: matched.payload.revision,
      blocks: this.resolveCanvasBlocks(matched.payload),
      ...(matched.payload.summary !== undefined ? { summary: matched.payload.summary } : {}),
      createdAt: firstCreatedAt,
      updatedAt: matched.createdAt,
      provenance: matched.payload.provenance,
    };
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

  // Persist standalone security audit events (e.g. blocked inputs / steering / interaction replies without a run).
  appendSecurityAuditEvent(input: {
    userId: string;
    sessionId?: string | null;
    nodeId: SecurityCheckpointId;
    action: string;
    ruleOrGuard?: string | null;
    summary: string;
    eventType?: SecurityAuditEvent["eventType"];
  }): void {
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO security_audit_event
           (id, user_id, session_id, node_id, event_type, action, rule_or_guard, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        createId("aud"),
        input.userId,
        input.sessionId ?? null,
        input.nodeId,
        input.eventType ?? "guardrail.hit",
        input.action,
        input.ruleOrGuard ?? null,
        input.summary,
        now,
      );
  }

  listSecurityEvents(filter?: ListSecurityEventsFilter): SecurityAuditEvent[] {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    const conds: string[] = [
      "re.event_type IN ('policy.denied', 'guardrail.hit', 'interaction.requested')",
    ];
    const args: Array<string | number> = [];

    if (filter?.userId) {
      conds.push("s.user_id = ?");
      args.push(filter.userId);
    }
    if (filter?.since) {
      conds.push("re.created_at >= ?");
      args.push(filter.since);
    }

    const rows = this.db.sqlite
      .prepare(
        `SELECT re.id, re.event_type, re.payload_json, re.created_at,
                r.task_id, r.agent_id, t.session_id, s.user_id, s.title AS session_title
         FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         JOIN session s ON s.id = t.session_id
         WHERE ${conds.join(" AND ")}
         ORDER BY re.created_at DESC, re.rowid DESC
         LIMIT ?`,
      )
      .all(...args, limit * 3) as Array<{
      id: string;
      event_type: string;
      payload_json: string;
      created_at: string;
      task_id: string;
      agent_id: string;
      session_id: string;
      user_id: string;
      session_title: string | null;
    }>;

    const out: SecurityAuditEvent[] = [];
    for (const row of rows) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (row.event_type === "interaction.requested" && payload.kind !== "approval") {
        continue;
      }
      const nested =
        payload.payload && typeof payload.payload === "object"
          ? (payload.payload as Record<string, unknown>)
          : null;
      const nodeId = (payload.nodeId ??
        nested?.nodeId ??
        "pretool.approval") as SecurityCheckpointId;
      const action =
        row.event_type === "policy.denied"
          ? "deny"
          : row.event_type === "interaction.requested"
            ? "require_approval"
            : String(payload.action ?? "redact");

      if (filter?.nodeId && nodeId !== filter.nodeId) continue;
      if (filter?.action && action !== filter.action) continue;

      const toolName =
        typeof payload.toolName === "string"
          ? payload.toolName
          : typeof nested?.toolName === "string"
            ? nested.toolName
            : null;
      const ruleOrGuard =
        typeof payload.ruleId === "string"
          ? payload.ruleId
          : typeof payload.guardId === "string"
            ? payload.guardId
            : typeof nested?.guardId === "string"
              ? nested.guardId
              : toolName;
      const summary =
        typeof payload.preview === "string"
          ? payload.preview
          : typeof payload.reason === "string"
            ? payload.reason
            : typeof nested?.reason === "string"
              ? nested.reason
              : typeof payload.title === "string"
                ? payload.title
                : row.event_type;

      out.push({
        id: row.id,
        createdAt: row.created_at,
        eventType: row.event_type as SecurityAuditEvent["eventType"],
        nodeId,
        action,
        ruleOrGuard,
        toolName,
        summary,
        userId: row.user_id,
        sessionId: row.session_id,
        sessionTitle: row.session_title,
        taskId: row.task_id,
        agentId: row.agent_id,
      });
    }

    // Merge standalone security_audit_event rows (e.g. blocked inputs / steering / interaction replies).
    const saConds: string[] = [];
    const saArgs: Array<string | number> = [];
    if (filter?.userId) {
      saConds.push("sa.user_id = ?");
      saArgs.push(filter.userId);
    }
    if (filter?.nodeId) {
      saConds.push("sa.node_id = ?");
      saArgs.push(filter.nodeId);
    }
    if (filter?.action) {
      saConds.push("sa.action = ?");
      saArgs.push(filter.action);
    }
    if (filter?.since) {
      saConds.push("sa.created_at >= ?");
      saArgs.push(filter.since);
    }
    const saWhere = saConds.length > 0 ? `WHERE ${saConds.join(" AND ")}` : "";
    const saRows = this.db.sqlite
      .prepare(
        `SELECT sa.id, sa.user_id, sa.session_id, sa.node_id, sa.event_type, sa.action,
                sa.rule_or_guard, sa.summary, sa.created_at, s.title AS session_title
         FROM security_audit_event sa
         LEFT JOIN session s ON s.id = sa.session_id
         ${saWhere}
         ORDER BY sa.created_at DESC, sa.rowid DESC
         LIMIT ?`,
      )
      .all(...saArgs, limit) as Array<{
      id: string;
      user_id: string;
      session_id: string | null;
      node_id: string;
      event_type: string;
      action: string;
      rule_or_guard: string | null;
      summary: string;
      created_at: string;
      session_title: string | null;
    }>;

    for (const row of saRows) {
      out.push({
        id: row.id,
        createdAt: row.created_at,
        eventType: row.event_type as SecurityAuditEvent["eventType"],
        nodeId: row.node_id as SecurityCheckpointId,
        action: row.action,
        ruleOrGuard: row.rule_or_guard,
        toolName: null,
        summary: row.summary,
        userId: row.user_id,
        sessionId: row.session_id ?? "",
        sessionTitle: row.session_title,
        taskId: "",
        agentId: "",
      });
    }

    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return out.slice(0, limit);
  }

  countSecurityEventsByNodeSince(since: string, userId?: string): Record<string, number> {
    const conds: string[] = [
      "re.event_type IN ('policy.denied', 'guardrail.hit', 'interaction.requested')",
      "re.created_at >= ?",
    ];
    const args: Array<string | number> = [since];
    if (userId) {
      conds.push("s.user_id = ?");
      args.push(userId);
    }

    const rows = this.db.sqlite
      .prepare(
        `SELECT re.event_type, re.payload_json
         FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         JOIN session s ON s.id = t.session_id
         WHERE ${conds.join(" AND ")}`,
      )
      .all(...args) as Array<{ event_type: string; payload_json: string }>;

    const counts: Record<string, number> = {};
    for (const row of rows) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (row.event_type === "interaction.requested" && payload.kind !== "approval") {
        continue;
      }
      const nested =
        payload.payload && typeof payload.payload === "object"
          ? (payload.payload as Record<string, unknown>)
          : null;
      const nodeId = String(payload.nodeId ?? nested?.nodeId ?? "pretool.approval");
      counts[nodeId] = (counts[nodeId] ?? 0) + 1;
    }

    const saConds: string[] = ["created_at >= ?"];
    const saArgs: Array<string | number> = [since];
    if (userId) {
      saConds.push("user_id = ?");
      saArgs.push(userId);
    }
    const saCounts = this.db.sqlite
      .prepare(
        `SELECT node_id, COUNT(*) AS cnt FROM security_audit_event WHERE ${saConds.join(" AND ")} GROUP BY node_id`,
      )
      .all(...saArgs) as Array<{ node_id: string; cnt: number }>;
    for (const row of saCounts) {
      counts[row.node_id] = (counts[row.node_id] ?? 0) + Number(row.cnt);
    }

    return counts;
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
