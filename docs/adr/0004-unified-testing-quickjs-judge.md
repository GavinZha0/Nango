# ADR-0004: Unified Test Platform, QuickJS WASM Assertions, and Tool-Free Judge

- **Status**: Accepted (Implementation scheduled for P3)
- **Date**: 2026-12-20

## Context
Nango v1 fragmented Verification (MCP), Evaluation (Agent), and Web Auto (Playwright) into separate tables, runners, and progress streams, ran JS assertions inside non-isolated `node:vm`, and gave the LLM Judge full tool surfaces.

## Decision
1. Unify all three subsystems behind one `TestSuite` file contract, immutable compiled plan, unified `Evidence` model, and kernel Task/Event stream.
2. Execute JS assertions inside **QuickJS WASM** (memory limit, interrupt deadline, no pending jobs, strict boolean result).
3. Run LLM evaluation via **tool-free structured `generateObject`** (`rule`/`accuracy` binary verdicts, 1–5 scores for quality dimensions), **opened to MCP Verification as well** as Evaluation and Web Auto.
4. Decouple browser execution behind the `UIAutomationDriver` extension point (default driver: the Playwright library in a daemon-managed worker pool; chat agents write scripts with the separate browser tools).

## Consequences
- Closes the `node:vm` security escape surface and eliminates Judge tool-injection risk.
- Adding Chrome DevTools MCP, Puppeteer MCP, or Stagehand requires zero changes to `TestRunner` or assertions.
