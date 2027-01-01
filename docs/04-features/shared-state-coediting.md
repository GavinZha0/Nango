# Shared State, Dual-Mode Co-Editing & In-Chat Interactive UI

> **Scope**: Real-time left-panel awareness (`WorkspaceContext`), dual editing modes (Human-Confirmed Draft Co-Editing vs. Autonomous Batch Save), WebMCP-aligned `ClientToolRegistry` over WebSocket RPC, Zod `.strict()` resource schemas, and A2UI-powered persisted interactive chat components.  
> **Status**: Implemented — Editor Registration Stack (`agent`, `skill`, `mcp`, `kb` editors), `sanitizeDraft`, `workspaceContext` on `run.start`, server tools `propose_page_edit` / `discard_page_edit` dispatched via targeted `client_tool.request` / `client_tool.result`, `workspace.updated` refresh, persisted `interaction` cards (approval / question / plan_confirm). Planned — `context.update`, `ClientToolRegistry` / `useClientTool`, server-exposed `navigate_to`, `draft-schemas.ts` + 6 guards, optimistic locking, A2UI surfaces, Mode B batch tools for testing/workflow.  
> **Related Specs**: [Protocol & Gateway](../01-architecture/protocol-and-gateway.md) · [HITL Interactions](../02-kernel/hitl-interactions.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Core Model: Ambient Awareness + Two Explicit Editing Modes

Nango replaces V1's CopilotKit shared-state glue (`useAgentContext` / `useFrontendTool` / `useHitlTool`) with a **self-owned WebSocket protocol** over `useNangoChat` and `RuntimeGateway`—keeping 100% of V1's proven UX (Editor Registration Stack, 150ms debounced snapshots, 3-layer progressive disclosure, Zod `.strict()` validation, real diffing, amber Save barrier) while eliminating provider remounts and stale-cache quirks.

Crucially, AI-assisted resource editing is cleanly divided into **two complementary modes**:

| Dimension | Mode A: Draft Co-Editing (Human-Confirmed) | Mode B: Autonomous Batch Save (Server-Driven) |
|---|---|---|
| **Best For** | Fine-grained single-resource editing: refining an Agent's system prompt, editing `SKILL.md`, tuning a test case assertion, updating DataSource/SSH/Schedule forms | High-volume or structured generation: batch-creating 10 regression test cases for an MCP tool, distilling chat notes into a new KB page |
| **Execution Path** | Frontend `client_tool` RPC (`propose_page_edit` / `discard_page_edit`) | Server-side domain tools (`write_kb_page`, `create_schedule`; planned: `batch_create_test_cases`) |
| **Write Barrier** | **Never writes to disk**: stages in-memory form state → computes real diff → highlights amber **Save** button → human clicks Save to persist (or one-click baseline rollback) | Writes directly to `~/Nango/space/` → `WorkspaceManager` atomically reloads snapshot → broadcasts `workspace.updated` over WS → **left panel refreshes automatically** |
| **Security & Review** | Active-editor / resource-type / read-only guards today (planned: 6 guards + Zod `.strict()`) | Gated by `SecurityGateway` (`auto` prompts on critical calls and on writes unless `allowWrites`; `never` runs autonomously). Batch-created test cases default to `enabled: false` for human review; destructive deletes remain human-only |

**Codeflows use a server-side variant of Mode A**: the agent iterates on a draft held as a Canvas `codeflow` item (create, patch, run, self-repair without approval), and only the user's **Save to Codeflows** click writes `codeflows/` (see [datasources-and-codeflow.md](./datasources-and-codeflow.md)). The publish triggers the same `workspace.updated` reload as Mode B.

Both modes compose seamlessly (planned example): e.g., the QA Copilot can batch-generate 8 MCP test cases to disk via **Mode B**, wait for `workspace.updated` to refresh the list, call `navigate_to` to focus a specific case, and co-edit its assertions with the user via **Mode A**.

---

## 2. End-to-End Architecture

```mermaid
flowchart TD
    subgraph UI["Left Panel & Chat UI (packages/ui — React 19 + Zustand)"]
        Editor["Active Editor / Inspector<br/>(Editor Registration Stack)"]
        Reg["ClientToolRegistry<br/>(WebMCP-style useClientTool)"]
        Chat["Right Chatbot<br/>(useNangoChat + A2UI Surface)"]
    end

    subgraph Daemon["Runtime Daemon (packages/runtime)"]
        GW["RuntimeGateway<br/>(WS Targeted Routing)"]
        Loop["agent-loop.ts + ToolRegistry<br/>(SecurityGateway)"]
        Domain["Server Domain Tools<br/>(Tests / Codeflow / KB)"]
        WM["WorkspaceManager<br/>(fs.watch Atomic Reload)"]
    end

    Editor -->|"150ms debounce + sanitizeDraft"| Chat
    Reg -->|"Active client tool schemas"| Chat
    Chat -->|"ws: run.start (+ planned context.update)"| GW
    GW --> Loop

    Loop -->|"Mode A: ws client_tool.request<br/>(targeted to originating socket)"| Chat
    Chat -->|"Dispatch & 6 guards"| Reg
    Reg -->|"Real diff + amber Save"| Editor
    Chat -->|"ws: client_tool.result"| GW

    Loop -->|"Mode B: write tool"| Domain
    Domain -->|"Write ~/Nango/space/"| WM
    WM -->|"ws: workspace.updated"| Chat
    Chat -->|"Auto-refresh left view"| Editor
```

---

## 3. Ambient Context Awareness (Left → Right → Server)

### 3.1 Editor Registration Stack (`useCoeditingStore`)
- Registered today by the Agent, Skill, KB, and MCP/asset editors (`EditableResourceType = "agent" | "skill" | "mcp" | "kb"`).
- Editors and nested drawers (e.g., a Test Case Inspector opened inside a Suite Editor) push an `EditorRegistration` onto `editors: EditorRegistration[]`.
- `activeEditor` is always the top of the stack (`editors[editors.length - 1] ?? null`). Closing a child drawer cleanly pops focus back to the parent editor with zero orphaned state.

### 3.2 `WorkspaceContext` Payload & Live `context.update`
The active editor publishes its context after running `sanitizeDraft()`, which replaces values of keys matching `apiKey|password|secret|token|privateKey` with `[REDACTED]`. Current shape (`WorkspaceContextSchema`, `packages/shared/src/protocol.ts`):

```ts
export interface WorkspaceContext {
  view: string;                      // e.g. "agent-editor" | "skill-editor" | "kb-editor" | "mcp-inspector"
  path?: string;
  resourceType?: string;
  resourceId?: string | null;
  isReadOnly?: boolean;
  draft?: Record<string, unknown>;   // sanitized editor data
  summary?: string;
}
```

- **Initial Sync**: Sent with `ws: run.start`; the gateway keeps it per session and `resolveSystem` appends it as the read-only `## Active Workspace Context` block.
- **Planned**: a 150ms-debounced `useCoeditingDraft` hook, `clientTools?: ClientToolDescriptor[]`, and an incremental `ws: context.update { sessionId, workspaceContext }` message so mid-run page switches or field edits reach the next step.

### 3.3 Progressive Snapshots & Zero-Token Suggestions (Planned)
1. **3-Layer Snapshots for Multi-Item Editors** (`skills`, `kb`, `verification`, `evaluation`, `web-auto`):
   - **Container**: suite / skill / collection metadata (`id`, `name`, `description`).
   - **Sitemap**: lightweight list of child items (names/paths/descriptions only—no bodies).
   - **Focused Item**: full editable fields of the currently selected case/file/page (or `null`).
2. **Trace Inspection (L1 + L2)**:
   - `/trace/:id` registers with `isReadOnly: true` and publishes a compact L1 summary (`traceId`, `status`, `runs`, `toolFailures`, `durationMs`, `turns`).
   - Deep payload inspection uses the server-side `get_trace_details(run, role)` tool on demand, avoiding prompt bloat.
3. **Zero-Token Starter Suggestions & `@` Dynamic Context Picker**:
   - Starter suggestions are computed deterministically on the frontend from `activeView` + `activeResourceId` (e.g., *"Optimize system prompt"* on `/agents/:id`, *"Generate regression test cases"* on `/mcp/:id`) with zero LLM calls.
   - **Composer `@` Picker (P2/P3)**: Typing `@` in `ChatPanel` lets engineers explicitly attach workspace assets (`@skill:<id>`, `@kb:<path>`, `@ssh:<host>`, `@db:<source>`, `@dir:<path>`) to the current turn's `workspaceContext`—zero kernel changes required.

---

## 4. WebMCP-Aligned `ClientToolRegistry` (Mode A)

Today `propose_page_edit` / `discard_page_edit` are hardcoded as server tools in `create-runtime.ts` (`resourceType: agent | skill | mcp | kb`, `draftData`) and dispatched by `handleClientTool` in `coediting.ts`, which also handles a client-only `navigate_to` (not yet exposed as a server tool). Planned: V2 implements a lightweight (~80 lines) **`ClientToolRegistry`** modeled directly on the W3C **WebMCP** `document.modelContext.registerTool()` contract:

```ts
export interface ClientToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // Derived from Zod via z.toJSONSchema()
}

export interface ClientToolRegistration extends ClientToolDescriptor {
  execute: (args: unknown, signal: AbortSignal) => Promise<unknown>;
}
```

### 4.1 Declarative Hook (`useClientTool`)
Any mounted page, editor, or canvas (Codeflow page, Artifact viewer, MCP debugger) registers its own client-side actions and cleans them up automatically on unmount:

```ts
useClientTool({
  name: "propose_page_edit",
  description: "Stage a draft edit on the active left-panel editor (user clicks Save to persist).",
  inputSchema: ProposePageEditJsonSchema,
  execute: async (args) => executeProposePageEdit(args),
});
```

- **Dynamic Server Binding**: `RuntimeGateway` reads `workspaceContext.clientTools` for the session and dynamically wraps them into `ToolRegistry` for the active turn—adding a new page-specific action (e.g., `focus_codeflow_node`) requires **zero backend code changes**.
- **Future WebMCP Interop**: Because the registration shape mirrors `document.modelContext.registerTool`, bridging native browser/Electron WebMCP when stabilized requires only a thin adapter.

### 4.2 Targeted Single-Socket Routing & Team Concurrency
- `RuntimeGateway` tracks `(userId, sessionId, owningSocket)` updated on `session.create`, `session.subscribe`, `run.start`, `steering.send`, and `followup.send`. Falls back to any socket subscribed to the session; with no connected client (or after a 15s timeout) the call fails with an error result.
- `invokeClientTool()` sends `client_tool.request` **only to the owning socket**—eliminating race conditions across multiple tabs or users.
- **Shared-Asset Save Concurrency (P2.5, planned)**: Save endpoints (`PUT /api/workspace/*`) carry optimistic locking (`etag` / `mtime` check) so concurrent edits by two teammates never silently overwrite each other. Under GitOps read-only Team Server mode, shared-asset editors automatically render `isReadOnly: true`, guiding changes to local workbenches + Git push.

### 4.3 Six Guards & Zod `.strict()` Single Source of Truth (Planned)
Today `handleClientTool` enforces: active editor present, matching `resourceType`, not read-only, `draftData` is an object; `applyDraft` returns `appliedFields` and `highlightSave`.

Planned: all 10 editable resource draft schemas (`agent`, `skill`, `kb`, `mcp`, `datasource`, `ssh`, `schedule`, `codeflow`, `test_suite`, `test_case`) live in `packages/shared/src/draft-schemas.ts` as `.strict()` Zod schemas (driving frontend validation, JSON Schema export, and compact prompt contracts).

`propose_page_edit` enforces 6 guards before mutating form state:
1. **Active Editor Guard**: Reject if `activeEditor === null`.
2. **Non-Empty Guard**: Reject empty `{}` payloads.
3. **Resource Type Guard**: Reject if `args.resourceType !== activeEditor.resourceType`.
4. **Read-Only Guard**: Reject if `activeEditor.isReadOnly === true`.
5. **Zod `.strict()` Guard**: Reject unknown keys, invalid enums, or out-of-range numbers with actionable validation feedback.
6. **Real-Diff Guard**: Back up `preDraft` baseline, apply changes, compute `appliedFields`. If `appliedFields.length === 0`, keep Save unlit and return `{ isError: true }`; otherwise highlight Save in amber and return `{ status: "success", appliedFields }`.

---

## 5. In-Chat Interactive UI via A2UI v1.0 + Persisted `interaction`

> Implemented: persisted `interaction` rows resolved via `ws: interaction.resolve`, rendered by the AI Elements `Confirmation` card for `approval`, `question`, and `plan_confirm`. Planned: A2UI surfaces for `question` / `form` and `ask_user_*` helpers.

V1 relied on CopilotKit `useHitlTool` + an in-memory `HitlPendingRegistry` for `ask_user_choice`, `ask_user_confirmation`, and `ask_user_datetime`—meaning any page reload or daemon restart broke pending prompts.

V2 unifies all in-chat interactive prompts onto the **micro-kernel persisted `interaction` table** and renders general prompts using **A2UI v1.0 Surfaces**:

```mermaid
sequenceDiagram
    autonumber
    participant Agent as Agent / Strategy
    participant Kernel as NangoKernel (SQLite)
    participant UI as ChatPanel (A2UI / Confirmation)

    Agent->>Kernel: primitives.ask({ kind, title, payload })
    Note over Kernel: Single tx: interaction=pending, task=waiting_interaction, outbox=desktop.<br/>Run ends; zero memory held.
    Kernel-->>UI: ws: event (interaction.requested)

    alt kind === "approval" | "plan_confirm" (Security-Critical)
        UI->>UI: Render fixed AI Elements Confirmation / PlanCard<br/>(shows frozen toolName, args, reason — non-spoofable)
    else kind === "question" | "form" (General Interactive UI)
        UI->>UI: Render <A2uiView mode="live" surface={payload.a2ui} /><br/>(choice chips, multi-select, date/time picker, structured form)
    end

    Note over UI: Survives page refresh & daemon restart
    UI->>Kernel: ws: interaction.resolve { interactionId, decision: action.context }
    UI->>UI: Switch surface to <A2uiView mode="snapshot" /> (read-only)
    Kernel->>Agent: Schedule resumed Run with ctx.resumeInteractions
```

### Why This Split Works Cleanly
- **Fixed Security Cards (`approval` / `plan_confirm`)**: Tool approvals and plan confirmations always render with Nango's fixed security UI (`Confirmation` component) displaying the exact frozen tool name, parameters, and policy reason—LLMs cannot alter layout or copy to trick users into approving risky actions.
- **A2UI Surfaces (`question` / `form`)**: Choice selectors, date/time pickers, and multi-field parameter forms all reuse the same **A2UI v1.0 renderer and catalog** (official `@a2ui/react` + Nango custom catalog) used by Canvas and Artifacts (see [canvas-artifacts-sharing.md](./canvas-artifacts-sharing.md)). Form surfaces are inputs: they stay in chat and are never saved as Artifacts.
  - Built-in convenience helpers (e.g. `ask_user_choice`, `ask_user_form`) compile concise parameters into a standard A2UI Surface JSON stored in `interaction.payload`.
  - Submitting the A2UI form fires the v1.0 `action` message → `useNangoChat` dispatches `interaction.resolve` with `action.context`.
  - Historical chats and resolved prompts render automatically in read-only `snapshot` mode with full keyboard accessibility (`Tab`, `Enter`/`Space`, `disabled`, ARIA `role="group"`).

---

## 6. Implementation Status & Roadmap

### Already Implemented (P1.2 / P1.3)
- `useCoeditingStore` with Editor Registration Stack, `sanitizeDraft`, and basic `propose_page_edit` / `discard_page_edit` / client-only `navigate_to` dispatch ([packages/ui/src/store/coediting.ts](../../packages/ui/src/store/coediting.ts)).
- `useNangoChat` WebSocket client handling `CanonicalEvent`, `session.subscribe`, per-session event filtering, `client_tool.request` / `client_tool.result`, and `workspace.updated` ([packages/ui/src/hooks/useNangoChat.ts](../../packages/ui/src/hooks/useNangoChat.ts)).
- AI Elements `Confirmation` card and `(userId, sessionId, owningSocket)`-targeted `RuntimeGateway.invokeClientTool()` RPC ([packages/runtime/src/gateway/server.ts](../../packages/runtime/src/gateway/server.ts)).

### Follow-Up Work (P1.4 – P3)
1. **P1.4 (Transport & Registry Upgrade)**:
   - Add `ws: context.update` message schema in [packages/shared/src/protocol.ts](../../packages/shared/src/protocol.ts).
   - Upgrade `coediting.ts` to the WebMCP-aligned `ClientToolRegistry` + `useClientTool()` hook, and bind dynamic `workspaceContext.clientTools` in `create-runtime.ts` / `ToolRegistry`.
2. **P2 / P2.5 (Schemas, Progressive Snapshots, Optimistic Locking & Suggestions)**:
   - Add `packages/shared/src/draft-schemas.ts` (Zod `.strict()` schemas for all 10 resource types) + 6-guard `executeProposePageEdit` + `useCoeditingDraft` (150ms debounce + 3-layer snapshots) + zero-token view starter suggestions.
   - Add optimistic locking (`etag`/`mtime`) on shared-asset saves and GitOps `isReadOnly` mode for Team Server.
   - Add server-side `get_trace_details` tool for Trace L2 drill-down.
3. **P3 (A2UI Interactive Prompts & Mode B Integration)**:
   - Wire `<A2uiView mode="live" | "snapshot" />` into `ChatPanel` for `question` / `form` interactions, mapping A2UI `action` → `interaction.resolve` (ships with Canvas S1).
   - Connect Mode B server-side batch tools (Testing / KB) and Codeflow publishing to `WorkspaceManager` live reload so the left panel updates seamlessly.

### Verification Gate
- **Mode A Co-Editing test**: Open Agent editor → `propose_page_edit` passes all 6 guards & Zod `.strict()` → amber Save highlights → `discard_page_edit` restores exact `preDraft` baseline; invalid field or wrong `resourceType` returns `{ isError: true }`.
- **Multi-Tab Isolation test**: Connect 2 WS clients → `client_tool.request` delivers only to the session's originating tab.
- **Mode B Batch Save test**: Server tool writes new test cases → `workspace.updated` fires → UI list updates automatically without clicking Save.
- **Persisted A2UI Interaction test**: Agent calls `ask(kind="form")` with A2UI payload → refresh browser / restart daemon → A2UI surface renders from SQLite pending `interaction` → submitting the A2UI `action` resolves interaction, switches surface to read-only `snapshot`, and resumes agent run.
