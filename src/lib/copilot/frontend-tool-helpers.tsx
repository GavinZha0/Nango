"use client";

/**
 * Frontend-tool registration helpers for the chat surface.
 *
 * Two hooks live here, both wrap CopilotKit v2 primitives to fix
 * sharp edges we hit in practice:
 *
 *   - {@link useValidatedFrontendTool} — adds runtime Zod validation
 *     to a `useFrontendTool` registration. CopilotKit v2's own
 *     `parseToolArguments` only does `JSON.parse` + an "is it an
 *     object" check before invoking the handler; the declared Zod
 *     schema is used only to derive the JSON Schema the LLM sees.
 *     This wrapper re-runs `safeParse` at handler entry and returns
 *     a structured `{ isError: true, severity: "error", message }`
 *     envelope on failure — same shape understood by
 *     `WildcardToolRenderer` so the user gets a red badge + inline
 *     diagnostic.
 *
 *   - {@link useHitlTool} — pure DX shrink-wrap for the Human-In-The-Loop
 *     tools (`ask_user_choice`, `_confirmation`, `_datetime`). Encapsulates
 *     the `toolCallId`-keyed {@link HitlPendingRegistry}, cooperative
 *     `AbortSignal` cancellation on Stop, hook-level unmount cleanup
 *     (resolves outstanding prompts with {@link HITL_CANCELLED}), the
 *     per-call `respond` callback, and the `adaptRenderProps` boundary.
 *
 * Both helpers MUST be called inside `<CopilotKitProvider>` — they
 * internally call `useFrontendTool` / `useRenderTool` which depend
 * on CopilotKit context.
 *
 * See docs/chat-interactive-ui.md.
 * @see docs/diagrams/frontend-tool-flow.html
 */

import React, { useEffect, useState, type ReactElement } from "react";
import type { ZodType } from "zod";

import {
  useFrontendTool,
  useRenderTool,
  type FrontendToolHandlerContext,
} from "@/lib/copilot/client";
import {
  HITL_CANCELLED,
  HITL_CANCELLED_NOTE,
  HitlPendingRegistry,
} from "@/lib/copilot/hitl-registry";
import { formatZodIssues } from "@/lib/copilot/zod-format";
import type { HitlRenderProps } from "@/components/chat-interactive/types";

// Re-export so existing imports keep working. New code can import
// directly from `@/lib/copilot/zod-format` or `@/lib/copilot/hitl-registry`.
export { formatZodIssues, HITL_CANCELLED, HITL_CANCELLED_NOTE, HitlPendingRegistry };

// ---------------------------------------------------------------------------
// useValidatedFrontendTool
// ---------------------------------------------------------------------------

/** Standard structured-error envelope. Matches the contract
 *  `detectToolResultStatus` + `extractErrorMessage` already consume,
 *  so `WildcardToolRenderer` renders these as a red "Error" badge
 *  with the message inlined in the header. */
export interface FrontendToolValidationError {
  isError: true;
  severity: "error";
  message: string;
}

/** CopilotKit v2's render prop shape (from `ReactToolCallRenderer<T>`).
 *  Re-declared locally as a thin alias so callers don't need to import
 *  CopilotKit type internals. */
type FrontendToolRender<T extends Record<string, unknown>> = NonNullable<
  Parameters<typeof useFrontendTool<T>>[0]["render"]
>;

export interface ValidatedFrontendToolConfig<
  T extends Record<string, unknown>,
> {
  name: string;
  description: string;
  parameters: ZodType<T>;
  /** Handler receives ALREADY-PARSED args and CopilotKit's handler context. */
  handler: (args: T, context: FrontendToolHandlerContext) => Promise<unknown>;
  /** Optional inline renderer. When provided, behaves identically to
   *  `useFrontendTool({ render })` — same `addHookRenderToolCall`
   *  registration, same exact-name-over-wildcard matcher precedence. */
  render?: FrontendToolRender<T>;
  /** Optional availability toggle. Matches useFrontendTool's available prop. */
  available?: boolean;
}

/**
 * `useFrontendTool` + automatic runtime Zod validation.
 *
 * On invalid args the wrapped handler short-circuits with a
 * {@link FrontendToolValidationError} envelope, never reaching the
 * caller's `handler`. CopilotKit's core type-detects the return
 * value (object → JSON.stringify automatically), so callers should
 * return plain objects — no manual JSON.stringify needed.
 *
 * The optional `render` prop is forwarded to `useFrontendTool` for
 * tools that want the handler/render coupled (e.g. handoff). HITL
 * tools should NOT use this prop — they go through `useHitlTool`,
 * which registers render via a separate `useRenderTool` so the
 * adapter can branch on streaming `status`.
 */
export function useValidatedFrontendTool<T extends Record<string, unknown>>(
  config: ValidatedFrontendToolConfig<T>,
): void {
  useFrontendTool<T>({
    name: config.name,
    description: config.description,
    parameters: config.parameters,
    handler: async (
      rawArgs: T,
      context: FrontendToolHandlerContext,
    ): Promise<unknown> => {
      const parsed = config.parameters.safeParse(rawArgs);
      if (!parsed.success) {
        const validationError: FrontendToolValidationError = {
          isError: true,
          severity: "error",
          message: `${config.name} arguments failed schema validation: ${formatZodIssues(parsed.error)}`,
        };
        return validationError;
      }
      return config.handler(parsed.data, context);
    },
    ...(config.render !== undefined ? { render: config.render } : {}),
    ...(config.available !== undefined ? { available: config.available } : {}),
  });
}

// ---------------------------------------------------------------------------
// HITL render-prop adapter
// ---------------------------------------------------------------------------

/**
 * Normalise CopilotKit's per-status render props into the shape every
 * HITL component expects ({@link HitlRenderProps}).
 *
 * TypeScript cannot narrow `Partial<T> | T` based on `status` because
 * the parameter union isn't discriminated; the `as` casts are safe
 * because CopilotKit guarantees the correct shape per status at
 * runtime.
 *
 * `respond` is typed as `(value: unknown) => void` to accept both
 * sync and async callers; we cast it to the `Promise<void>` flavour
 * the component contract uses.
 */
function adaptRenderProps<T>(
  renderProps: {
    name: string;
    toolCallId: string;
    parameters: Partial<T> | T;
    status: "inProgress" | "executing" | "complete";
    result: string | undefined;
  },
  respond: ((value: unknown) => void) | undefined,
): HitlRenderProps<T> {
  switch (renderProps.status) {
    case "inProgress":
      return {
        name: renderProps.name,
        args: renderProps.parameters as Partial<T>,
        status: "inProgress" as const,
        result: undefined,
        respond: undefined,
      };
    case "executing":
      return {
        name: renderProps.name,
        args: renderProps.parameters as T,
        status: "executing" as const,
        result: undefined,
        respond: respond as (value: unknown) => Promise<void>,
      };
    case "complete":
      return {
        name: renderProps.name,
        args: renderProps.parameters as T,
        status: "complete" as const,
        result: renderProps.result ?? "",
        respond: undefined,
      };
  }
}

// ---------------------------------------------------------------------------
// useHitlTool
// ---------------------------------------------------------------------------

export interface HitlToolConfig<T extends Record<string, unknown>> {
  name: string;
  /** Without the `HITL_CANCELLED_NOTE` suffix — the helper appends it. */
  description: string;
  parameters: ZodType<T>;
  component: React.ComponentType<HitlRenderProps<T>>;
}

/**
 * One-line HITL tool registration.
 *
 * Wraps `useValidatedFrontendTool` + `useRenderTool` and correlates each
 * pending call by `toolCallId` through {@link HitlPendingRegistry}, with
 * cooperative `AbortSignal` cancellation on Stop and hook-level cleanup on
 * unmount (agent switch / CopilotKitProvider teardown).
 *
 * See docs/chat-interactive-ui.md.
 */
export function useHitlTool<T extends Record<string, unknown>>(
  config: HitlToolConfig<T>,
): void {
  const [registry] = useState(() => new HitlPendingRegistry());

  // CONTRACT: cancellation lives at the HOOK level, not component
  // level — React 19 strict mode double-mounts trigger
  // component-level cleanup prematurely (resolving Promises before
  // user interacts). This effect only fires on real
  // CopilotKitProvider teardown / agent switch.
  useEffect(
    () => () => {
      registry.cancelAll();
    },
    [registry],
  );

  // Handler half — Zod schema-validated, keyed by `context.toolCall.id`,
  // and cooperatively cancelled when `context.signal` aborts.
  useValidatedFrontendTool<T>({
    name: config.name,
    description: config.description + HITL_CANCELLED_NOTE,
    parameters: config.parameters,
    handler: async (_args, context): Promise<unknown> =>
      registry.register(context.toolCall.id, context.signal),
  });

  // Render half — wires the same name back to `component` and feeds a
  // `toolCallId`-bound `respond` callback while the tool is executing.
  useRenderTool({
    name: config.name,
    parameters: config.parameters,
    render: (props): ReactElement => {
      const respondForCall =
        props.status === "executing"
          ? async (value: unknown): Promise<void> => {
              registry.respond(props.toolCallId, value);
            }
          : undefined;
      const adapted = adaptRenderProps<T>(props, respondForCall);
      return React.createElement(config.component, adapted);
    },
  });
}
