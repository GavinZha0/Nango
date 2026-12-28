# Cross-Session Memory & Two-Tier Context Compaction

> **Scope**: File-first cross-session Memory (`~/Nango/space/users/<userId>/USER.md` for per-user preferences + shared `~/Nango/space/memory/MEMORY.md`, frozen session snapshots, character-budgeted `memory` tool, injection/secret defense) and Two-Tier Context Compaction (`BlobStore` externalization + watermark-based rolling semantic summaries decoupled from Handoff summaries).  
> **Related Specs**: [Agent Loop & Context](../02-kernel/agent-loop-and-context.md) · [Agents, Prompts & Orchestration](./agents-orchestration-teams.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Clear Boundary: Memory vs. KB vs. Compaction

| Mechanism | Purpose | Lifespan | Storage |
|---|---|---|---|
| **Memory** | Per-user preferences/profile (`users/<userId>/USER.md`, gitignored) and shared agent self-improvement notes (`memory/MEMORY.md`) | Across all sessions | Plain Markdown under `~/NangoSpace/` |
| **KB (LLM Wiki)** | Structured domain documentation, architecture notes, runbooks | Long-lived workspace asset | Folder tree in `~/NangoSpace/kb/` |
| **Context Compaction** | Keeps a long-running session within the model's context window | Within one session | `BlobStore` + `session.compaction_summary` + watermark |

---

## 2. File-First Cross-Session Memory

### 2.1 Filesystem Layout (`~/NangoSpace/users/` & `~/NangoSpace/memory/`)
Replaces V1's proposed `user_memory_entry` / `user_memory_quota` DB tables with transparent, Git-friendly, human-editable Markdown files:

```text
~/NangoSpace/
├── users/
│   └── <userId>/
│       └── USER.md            # Per-user profile, preferences, workflow habits (gitignored, isolated by ctx.userId)
└── memory/
    ├── MEMORY.md              # Shared agent self-improvement notes, recurring gotchas & verified patterns (Git-friendly)
    └── agents/
        └── <agentId>.md       # Optional per-agent isolated memory (when agent sets memoryScope: "per_agent")
```

### 2.2 Frozen Session Snapshot (Preserving Prompt Cache)
- **Session Start**: `PromptComposer` reads `users/<ctx.userId>/USER.md` + shared `memory/MEMORY.md` (or `memory/agents/<id>.md`) once and injects a frozen snapshot into the stable system prompt prefix.
- **Mid-Session Writes**: Calling the `memory` tool writes atomically to disk immediately, **without mutating the active session's system prompt**—keeping LLM Prompt Cache warm. The agent can call `memory(action: "read")` if it needs live state mid-session.
- **Next Session**: Fresh snapshot loaded from disk.

### 2.3 Agent-Driven `memory` Tool & Hard Character Budgets
Single tool with 4 actions (modeled on Hermes / V1 `memory.md`):

```ts
memory({
  action: "add" | "replace" | "remove" | "read",
  target: "user" | "memory",
  content?: string,     // for add
  old_text?: string,    // short unique substring for replace / remove
  new_content?: string, // for replace
})
```

- **Hard Character Budgets (No Silent Auto-Eviction)**: Default caps `USER.md <= 2,000 chars`, `MEMORY.md <= 4,000 chars`. If an `add` or `replace` exceeds the budget, the tool **refuses the write** and returns `{ ok: false, error: "MEMORY_BUDGET_EXCEEDED", currentChars, budgetLimit, entries }` so the agent explicitly compresses or removes stale entries rather than silently losing critical facts.
- **Security Scanning**: Every write runs through `SecretRedactor` (rejecting API keys, tokens, passwords) and control-tag neutralization (preventing persisted prompt-injection payloads). Users can inspect or edit memory files anytime in the UI or any IDE.

---

## 3. Two-Tier Context Compaction

Long-running tasks (dozens of tool steps or multi-hour sessions) stay within model context limits through two cleanly separated tiers:

### Tier 1 — Tool Output Externalization (`BlobStore`)
- Any `tool.result` exceeding `8 KB` is automatically spilled to content-addressed `~/.nango/blobs/<YYYY-MM>/<sha256>` at checkpoint commit time.
- Only a bounded preview + `blobRef` enters `run_event` and LLM context; the agent can inspect the full payload on demand if needed.

### Tier 2 — Watermark-Based Rolling Semantic Compaction
Fixes two structural gaps from the P0 prototype (overwriting `session.summary` used by Handoff, and reloading/re-compacting full `run_event` history from scratch on every new run):

1. **Dedicated Session Columns (`MIGRATIONS` v3 — v2 is `session.user_id`)**:
   - Split `session.summary` cleanly into:
     - `handoff_summary`: structured handoff note written by `primitives.handoff()`.
     - `compaction_summary`: rolling summary of compacted earlier turns.
     - `compacted_before_event_id`: watermark event ID so `reconstructHistory()` loads **only events strictly after the watermark** (bounded O(recent) DB read instead of unbounded full-session scans).
2. **Tool-Boundary-Safe Splitting**:
   - Triggered in `prepareStep` when estimated context exceeds the model threshold (default ~70% of window or `maxContextChars`).
   - Preserves the most recent `keepRecent` messages and aligns the split index so an `assistant` `tool-call` and its `tool` `tool-result` are never separated.
3. **Semantic Summarization via `resolveFastModel()`**:
   - Uses `resolveFastModel()` (falling back to a deterministic digest if no fast model is configured) to produce a concise structured summary preserving: user goals, key decisions, active `task.plan`, file paths/dataset refs, and unresolved blockers.

---

## 4. Implementation & Verification Status

### Implemented (Phase 1 & Phase 2)
- `MemoryStore` (`packages/runtime/src/memory/store.ts`) & `MemoryToolProvider` (`packages/runtime/src/memory/provider.ts`): file-first `users/<userId>/USER.md`, shared `memory/MEMORY.md`, and optional `memory/agents/<agentId>.md` (`memoryScope: "per_agent"`), hard char budgets (`2,000` / `4,000`), secret & control-tag rejection, atomic writes, and per-session frozen snapshot caching wired into `resolveSystem`.
- Cross-session episodic recall (`search_sessions` & `read_session_context` tools): SQLite `FTS5` `trigram` virtual table (`session_message_fts`, Migration v8) indexing only `text.message` (`user`/`assistant`, excluding `tool.result` errors), scoped strictly by `session.user_id`, with short-token fallback and disposable rebuild (`rebuildSessionSearchIndex()`).
- REST endpoints (`GET /api/memory`, `PUT /api/memory`) and full-height UI `Memory` editor (`packages/ui/src/components/MemoryView.tsx`).
- Watermark-based `handoff_summary`, `compaction_summary`, `compacted_before_event_id` columns and tool-boundary-safe `compactMessages` (with fixed image-part weighting).

### Follow-Up
- Optional fast-model semantic summarization for Tier-2 compaction.

### Verification Gate
- **Memory Budget & Security tests**: Adding past char limit returns `MEMORY_BUDGET_EXCEEDED` without mutating file; pasting an API key or `<system-reminder>` into `memory(add)` is rejected; mid-session write leaves active session system prompt unchanged.
- **Compaction Watermark & Handoff Isolation tests**: Triggering Tier-2 compaction advances `compacted_before_event_id` and preserves `handoff_summary` untouched; subsequent `run` loads only post-watermark events with balanced `tool-call` / `tool-result` pairs.
