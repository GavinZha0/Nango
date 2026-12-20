# Protocol & Security Gateway

## CanonicalEvent Envelope
Every executor normalizes upstream events into `CanonicalEvent` while preserving optional `raw`:
- Lifecycle: `run.started`, `step.started`, `run.finished`, `run.failed`
- Stream & tools: `text.delta`, `text.message`, `tool.call`, `tool.result`
- Coordination: `interaction.requested`, `interaction.resolved`, `plan.updated`, `handoff.completed`, `inbox.injected`, `custom`

## Error Contract
Typed `NangoError(code, message, details?)` with codes: `INVALID_STATE`, `NOT_FOUND`, `POLICY_DENIED`, `APPROVAL_REQUIRED`, `CONCURRENCY_LIMIT`, `ABORTED`, `INTERNAL`.

## Four-Layer Local Capability Security (`SecurityGateway`)
1. **Credential**: Secrets live in OS Keychain / env; tools only receive opaque references.
2. **Capability**: Per-agent `allowedTools` / `deniedTools` / `allowWrites`.
3. **Policy**: `workingDir` path jail + regex `PolicyRule` list (later SQL AST / SSH / SSRF / CSP).
4. **Approval**: Unattended or background write calls always return `require_approval`, suspending durably in `interaction`.
