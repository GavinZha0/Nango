# Chat Flow

This document describes the design decisions and current architecture of the chat UI flow.

## 1. threadId Management (UI Side)

### 1.1 Store Split
The workspace store maintains two thread ID fields to decouple recording from the UI logic:
- `runtimeThreadId`: Recorded after `onAgentRunStarted`. Used for history lists, URL synchronization, and API lookups. This value is never passed directly to the chat component.
- `explicitThreadId`: Set only when the user explicitly chooses a stored thread (e.g. history click or URL navigation). This value flows into the chat component to trigger history restoration.

### 1.2 `chatView` Slot Wrapper
To ensure all external hooks and the UI operate on the exact same CopilotKit agent instance (avoiding a branch A/B clone discrepancy), `<CopilotChat>` wraps its children in a `CopilotChatConfigurationProvider`. Our `ChatViewShell` / `ChatViewShellBody` mounts `useRegenerate`, `useInjectHandoffContext`, `useInterrupt` (external backend server interrupts via `BackendInterruptCard`), and `useA2UiOutcomeTap` (live A2UI surface sync) inside this provider subtree so they all resolve the live per-thread clone.

### 1.3 Tool Call Grouping (`display="line"`)
`STATIC_MESSAGE_VIEW` configures `toolCallDisplay: "line"` and passes `NangoToolCallGroup` (`src/components/copilotkit/NangoToolCallGroup.tsx`) via the `toolCallsView.group` slot. `NangoToolCallGroup` keeps single calls unwrapped, collapses multi-call cross-message groups into a compact summary line with Nango structured failure counts (`detectToolResultStatus`), and auto-expands in place (without remounting child cards) when any call in the group has a matching `toolCallId` in `pendingApprovals`.

### 1.4 Invariants
- Throughout one mounted `<CopilotChat>` session, `agent.threadId` remains stable.
- For a fresh session, `hasExplicitThreadId` remains `false` until the user explicitly switches threads.
- The agent instance subscribed by the UI and the one written to by external triggers must be the exact same object in memory.

## 2. HITL Tool Render Stability

CopilotKit v2 (`@copilotkit/react-core/v2`) defaults `properties`, `agents__unsafe_dev_only`, and `selfManagedAgents` to module-level stable empty objects internally, so callers do not need to pass frozen empty object stubs. Keep custom prop references passed to `<CopilotKitProvider>` (such as `renderActivityMessages` and `headers`) stable across renders so the provider does not needlessly reconnect or unmount Human-in-the-Loop (HITL) tool pickers.
