# Agent Loop, Steering & Context Compaction

Built in `packages/runtime/src/harness/agent-loop.ts` on **Vercel AI SDK v7** (`streamText`, `prepareStep`, `onStepEnd`, `toolApproval`).

## Execution Lifecycle
1. Reconstruct `ModelMessage[]` from `run_event` (or seed with `task.goal` and optional `task.input.attachments`). User image attachments are loaded from `BlobStore` as AI SDK v7 `{ type: "file", data, mediaType }` parts, and any unmatched historical `tool.call` is balanced with a synthetic error `tool-result` so provider APIs never fail with missing tool results.
2. If resuming from HITL (`ctx.resumeInteractions` — supports multiple parallel tool approvals in one step), append `interaction.resolved`. For `approval` with `toolCallId`, directly execute the frozen tool call (or record `denied` `tool.result`) so `tool-call` / `tool-result` pairs stay balanced for real LLM APIs.
3. Atomically drain unread `inbox` items for the session and persist `inbox.injected` in one SQLite transaction, injecting synthetic `read_inbox` tool call/result (untrusted data via `formatInboxAsData()`).
4. Wrap `tool.execute` so `tool.call` is persisted **before** tool execution starts (guaranteeing `recoverOnBoot` can detect and backfill mid-tool crashes), catch thrown tool errors into structured `{ isError: true }` results, and skip subsequent sibling tools if `ask`/`waitFor` already suspended the run.
5. In `prepareStep`: drain queued **Steering** messages (`TurnQueue`), persist them, and run 2-tier `compactMessages`.
6. Stop `streamText` cleanly at the step boundary when `maxSteps` is hit, `maxConsecutiveToolErrors` is reached, OR the run transitions to `waiting`/`sleeping`.
7. In `onStepEnd`: commit step events (deduping already-persisted `tool.call`, and emitting matching error `tool.result` entries for `toolApproval`-denied and SDK `tool-error` calls) + merged token usage via `store.commitStepCheckpoint()`.
8. Capture `part.type === "error"` from `fullStream`, normalize via `formatLlmError()`, atomically persist and emit structured `run.failed`, and mark the run and task `failed`.
9. On `tool-approval-request`: atomically persist `interaction` + `outbox` (with `userId`), release stream/memory, and exit with `status = "waiting"`.
10. When finished and `finalizeTask !== false`, mark `run` and `task` `completed` without double-counting `usage`.

## Dual Queue (`TurnQueue`)
- **Steering**: mid-turn redirect injected at the next `prepareStep` boundary.
- **Follow-up**: queued until current run settles, then dispatched as the next turn.

## Two-Tier Compaction (`compactMessages`)
- **Tier 1**: Trim oversized inline tool outputs (full payloads already reside in `BlobStore`).
- **Tier 2**: When total chars exceed `maxChars` (counting binary/image `file` parts at fixed weight instead of serializing raw bytes), fold older messages into a concise summary while preserving the most recent `keepRecent` messages, aligning the split boundary so a leading `tool` message is never orphaned from its `assistant` `tool-call`.
