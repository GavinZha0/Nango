# Cross-Session Memory & Two-Tier Context Compaction

> **Scope**: File-first cross-session Memory (`~/Nango/space/users/<userId>/USER.md` for per-user preferences + shared `~/Nango/space/memory/MEMORY.md`, frozen session snapshots, character-budgeted `manage_memory` tool, injection/secret defense) and Two-Tier Context Compaction (`BlobStore` externalization + inline truncation + watermark-based rolling summaries decoupled from Handoff summaries).  
> **Status**: Implemented — file-first memory, `manage_memory` / `search_sessions` / `read_session_context` tools, User Profile Memory editor, BlobStore externalization, inline tool-result truncation, non-LLM digest compaction with watermark. Planned — LLM semantic summarization and model-window-aware thresholds.  
> **Related Specs**: [Agent Loop & Context](../02-kernel/agent-loop-and-context.md) · [Agents, Prompts & Orchestration](./agents-orchestration-teams.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Clear Boundary: Memory vs. KB vs. Compaction

| Mechanism | Purpose | Lifespan | Storage |
|---|---|---|---|
| **Memory** | Per-user preferences/profile (`users/<userId>/USER.md`) and shared agent self-improvement notes (`memory/MEMORY.md`) | Across all sessions | Plain Markdown under `~/Nango/space/` |
| **KB (LLM Wiki)** | Structured domain documentation, architecture notes, runbooks | Long-lived workspace asset | Folder tree in `~/Nango/space/kb/` |
| **Context Compaction** | Keeps a long-running session within the model's context window | Within one session | `~/Nango/data/blobs/` + `session.compaction_summary` + watermark |

---

## 2. File-First Cross-Session Memory

### 2.1 Filesystem Layout (`~/Nango/space/users/` & `~/Nango/space/memory/`)
Replaces V1's proposed `user_memory_entry` / `user_memory_quota` DB tables with transparent, Git-friendly, human-editable Markdown files:

```text
~/Nango/space/
├── users/
│   └── <userId>/
│       └── USER.md            # Per-user profile, preferences, workflow habits (isolated by ctx.userId)
└── memory/
    ├── MEMORY.md              # Shared agent self-improvement notes, recurring gotchas & verified patterns (Git-friendly)
    └── agents/
        └── <agentId>.md       # Optional per-agent isolated memory (when agent sets memoryScope: "per_agent")
```

### 2.2 Frozen Session Snapshot (Preserving Prompt Cache)
- **Session Start**: `MemoryStore.getFrozenSnapshot()` (called from `resolveSystem`) reads `users/<ctx.userId>/USER.md` + shared `memory/MEMORY.md` (or `memory/agents/<id>.md`) once, caches it per session, and injects it right after the agent `systemPrompt` under `## Cross-Session Memory (Frozen Snapshot)`.
- **Mid-Session Writes**: Calling the `manage_memory` tool writes atomically to disk immediately, **without mutating the active session's system prompt**—keeping LLM Prompt Cache warm. The agent can call `manage_memory(action: "read")` if it needs live state mid-session.
- **Next Session**: Fresh snapshot loaded from disk.

### 2.3 Agent-Driven `manage_memory` Tool & Hard Character Budgets
Single tool with 4 actions (modeled on Hermes / V1 `memory.md`):

```ts
manage_memory({
  action: "add" | "replace" | "remove" | "read",
  target: "user" | "memory",
  content?: string,     // for add
  oldText?: string,     // short unique substring for replace / remove
  newContent?: string,  // for replace
})
```

- **Hard Character Budgets (No Silent Auto-Eviction)**: Default caps `USER.md <= 2,000 chars`, `MEMORY.md <= 4,000 chars`. If an `add` or `replace` exceeds the budget, the tool **refuses the write** and returns `{ ok: false, error: "MEMORY_BUDGET_EXCEEDED", currentChars, budgetLimit, entries }` so the agent explicitly compresses or removes stale entries rather than silently losing critical facts.
- **Security Scanning & Poisoning Defense**: Every write is rejected if it contains prompt-control tags (`<system-reminder>`, `<system>`, `<|im_start|>`, …), secret-looking keys/tokens, or any active vault secret (preventing persisted secrets and prompt-injection payloads). A `memory-poisoning` `SecurityGateway` policy guard additionally requires human approval before mutating shared `MEMORY.md` (`target: "memory"`) in unattended runs or after a run has ingested untrusted external data (`inbox.injected`, MCP/OpenAPI, or external agent tool results; taint survives HITL resume via persisted task events). Every mutation appends a `memory.updated` run event (`target`, `action`, `before`, `after`, `userId`, `agentId`, `taskId`) for audit/rollback. Users can inspect or edit memory files anytime in the UI or any IDE.

---

## 3. Two-Tier Context Compaction

Long-running tasks (dozens of tool steps or multi-hour sessions) stay within model context limits through two cleanly separated tiers:

### Tier 1 — Tool Output Externalization & Inline Truncation
- **Persistence (`BlobStore`, kernel)**: Any `tool.result` larger than `8 KB` is spilled to content-addressed `~/Nango/data/blobs/<YYYY-MM>/<sha256>` when the event is persisted; `run_event` keeps only a 400-char preview + `blobRef`.
- **In-context truncation (`compactMessages`, `packages/runtime/src/harness/compaction.ts`)**: On every step, each tool-result in the model context longer than `2,000` chars is truncated inline with a `[compacted, N chars; full output in BlobStore]` marker. Planned: an on-demand tool to read the full blob payload.

### Tier 2 — Watermark-Based Rolling Compaction
Fixes two structural gaps from the P0 prototype (overwriting `session.summary` used by Handoff, and reloading/re-compacting full `run_event` history from scratch on every new run):

1. **Dedicated Session Columns (`MIGRATIONS` v3 — v2 is `session.user_id`)**:
   - Split `session.summary` cleanly into:
     - `handoff_summary`: structured handoff note written by `primitives.handoff()` (injected as `## Handoff Summary`).
     - `compaction_summary`: rolling summary of compacted earlier turns (injected as `## Earlier Context Summary`).
     - `compacted_before_event_id`: watermark event ID so history reconstruction (`listMainSessionEvents`) loads **only events strictly after the watermark** (bounded O(recent) DB read instead of unbounded full-session scans).
2. **Tool-Boundary-Safe Splitting**:
   - Triggered in `prepareStep` when the last known `inputTokens` (carried across turns via `step.messages`) reaches `contextWindow × 0.75`; only when no token usage exists does it fall back to `estimateChars > contextWindow × 0.75 × 1.5` (images/files weighted as 1,000 chars each).
   - Preserves the most recent `keepRecent = 8` messages and moves the split backward so the recent window never starts with an orphaned `tool` result.
3. **Deterministic Digest (current)**:
   - Older messages are replaced by a single `[Compacted earlier context — N messages]` digest with each message truncated to 160 chars; the digest is persisted as `compaction_summary` and the watermark advances.
   - Planned: semantic summarization via a fast model (falling back to the deterministic digest) preserving user goals, key decisions, active `task.plan`, file paths/dataset refs, and unresolved blockers, replacing the deterministic digest.

---

## 4. Implementation & Verification Status

### Implemented (Phase 1 & Phase 2)
- `MemoryStore` (`packages/runtime/src/memory/store.ts`) & `MemoryToolProvider` (`packages/runtime/src/memory/provider.ts`): file-first `users/<userId>/USER.md`, shared `memory/MEMORY.md`, and optional `memory/agents/<agentId>.md` (`memoryScope: "per_agent"`), hard char budgets (`2,000` / `4,000`), secret & control-tag rejection, atomic writes, and per-session frozen snapshot caching wired into `resolveSystem`.
- Cross-session episodic recall (`search_sessions` & `read_session_context` tools): SQLite `FTS5` `trigram` virtual table (`session_message_fts`, Migration v8) indexing only `text.message` (`user`/`assistant`, excluding `tool.result` errors), scoped strictly by `session.user_id`, with short-token fallback and disposable rebuild (`rebuildSessionSearchIndex()`).
- REST endpoints (`GET /api/memory`, `PUT /api/memory`) and side-by-side Personal & Shared Memory editor in User Profile (`packages/ui/src/components/ProfileView.tsx`).
- Watermark-based `handoff_summary`, `compaction_summary`, `compacted_before_event_id` columns and token-budget-first `compactMessages`: each `step.messages` checkpoint persists `{ messages, inputTokens }`, and `reconstructTranscript` initializes `lastInputTokens` from the last post-watermark step. Compaction triggers on `lastInputTokens >= Math.floor(contextWindow * 0.75)` when token usage is present, and falls back to `estimateChars(messages) > Math.floor(contextWindow * 0.75 * 1.5)` only when `lastInputTokens` is absent/0 (conservative `1.5` chars/token for CJK; image parts weighted at `1,000` chars). Tier 1 prunes only older tool outputs while preserving `blobRef` + `read_tool_output` hints; Tier 2 folds older turns into a deterministic 160-char digest without splitting `tool-call` / `tool-result` pairs.
- Owner-checked `read_tool_output(ref, offset, limit)` (`OutputReaderToolProvider` in `packages/runtime/src/tools/results.ts`) for paging truncated tool outputs externalized to `BlobStore`.

### Follow-Up
- Optional fast-model semantic summarization for Tier-2 compaction.

### Verification Gate
- **Memory Budget & Security tests**: Adding past char limit returns `MEMORY_BUDGET_EXCEEDED` without mutating file; pasting an API key or `<system-reminder>` into `memory(add)` is rejected; mid-session write leaves active session system prompt unchanged.
- **Compaction Watermark & Handoff Isolation tests**: Triggering Tier-2 compaction advances `compacted_before_event_id` and preserves `handoff_summary` untouched; subsequent `run` loads only post-watermark events with balanced `tool-call` / `tool-result` pairs.
