# Agent Loop, Steering & Context Compaction

Built in `packages/runtime/src/agent-loop.ts` on **Vercel AI SDK v7** (`streamText`, `prepareStep`, `onStepEnd`, `toolApproval`).

## Execution Lifecycle
1. Reconstruct `ModelMessage[]` from `run_event` (or seed with `task.goal`).
2. If resuming from HITL (`ctx.resumeInteraction`), append `interaction.resolved`. For `approval` with `toolCallId`, directly execute the frozen tool call (or record `denied` `tool.result`) so `tool-call` / `tool-result` pairs stay balanced for real LLM APIs.
3. Drain unread `inbox` items for the session and inject synthetic `read_inbox` tool call/result (untrusted data via `formatInboxAsData()`).
4. Wrap `tool.execute` so `tool.call` is persisted **before** tool execution starts (guaranteeing `recoverOnBoot` can detect and backfill mid-tool crashes).
5. In `prepareStep`: drain queued **Steering** messages (`TurnQueue`), persist them, and run 2-tier `compactMessages`.
6. In `onStepEnd`: commit step events (deduping already-persisted `tool.call`) + merged token usage via `store.commitStepCheckpoint()`.
7. On `tool-approval-request`: atomically persist `interaction` + `outbox`, release stream/memory, and exit with `status = "waiting"`.
8. When finished and `finalizeTask !== false`, mark `run` and `task` `completed` without double-counting `usage`.

## Dual Queue (`TurnQueue`)
- **Steering**: mid-turn redirect injected at the next `prepareStep` boundary.
- **Follow-up**: queued until current run settles, then dispatched as the next turn.

## Two-Tier Compaction (`compactMessages`)
- **Tier 1**: Trim oversized inline tool outputs (full payloads already reside in `BlobStore`).
- **Tier 2**: When total chars exceed `maxChars`, fold older messages into a concise summary while preserving the most recent `keepRecent` messages, aligning the split boundary so a leading `tool` message is never orphaned from its `assistant` `tool-call`.
