# Agent Loop, Steering & Context Compaction

Built in `packages/runtime/src/agent-loop.ts` on **Vercel AI SDK v7** (`streamText`, `prepareStep`, `onStepEnd`, `toolApproval`).

## Execution Lifecycle
1. Reconstruct `ModelMessage[]` from `run_event` (or seed with `task.goal`).
2. If resuming from HITL, append `interaction.resolved` decision context.
3. Drain unread `inbox` items for the session and inject synthetic `read_inbox` tool call/result (untrusted data).
4. In `prepareStep`: drain queued **Steering** messages (`TurnQueue`), persist them, and run 2-tier `compactMessages`.
5. In `onStepEnd`: commit step events + merged token usage via `store.commitStepCheckpoint()`.
6. On `tool-approval-request`: atomically persist `interaction` + `outbox`, release stream/memory, and exit with `status = "waiting"`.

## Dual Queue (`TurnQueue`)
- **Steering**: mid-turn redirect injected at the next `prepareStep` boundary.
- **Follow-up**: queued until current run settles, then dispatched as the next turn.

## Two-Tier Compaction (`compactMessages`)
- **Tier 1**: Trim oversized inline tool outputs (full payloads already reside in `BlobStore`).
- **Tier 2**: When total chars exceed `maxChars`, fold older messages into a concise summary while preserving the most recent `keepRecent` messages.
