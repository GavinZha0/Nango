// Strategy tool-name resolution and human-interaction tools (ask / suggest_replies).
import type { KernelStore } from "@nango/kernel";
import {
  A2UI_CHAT_FORM_SET,
  A2UI_SPEC_VERSION,
  NANGO_A2UI_CATALOG_ID,
  toolError,
  validateA2uiMessages,
  type RunContext,
} from "@nango/shared";
import { tool, type ToolSet } from "ai";
import { z } from "zod";

export type StrategyPhase = "default" | "planning" | "execution" | "synthesis";

export interface StrategyPhaseSpec {
  readonly phase: StrategyPhase;
  readonly availablePhases: readonly StrategyPhase[];
  readonly includeProviderTools: boolean;
  readonly includeCoeditTools: boolean;
  readonly strategyTools: readonly string[];
  readonly extraSystemInstruction?: string;
}

export const PLAN_EXECUTE_PLANNING_INSTRUCTION =
  "Create a structured execution plan by calling the `submit_plan` tool with a non-empty `steps` array (`id`, `title`, optional `goal`, `agentId`, `dependsOn`). Use `dependsOn` only when a step requires earlier steps to finish first.";

export const PLAN_EXECUTE_SYNTHESIS_INSTRUCTION =
  "Synthesize the plan step results from the task tree into a concise final report. Explicitly report any failed or skipped steps without claiming they succeeded.";

function resolveInteractionTools(opts: {
  unattended: boolean;
  isAsyncChild?: boolean;
  deniedTools?: readonly string[];
}): string[] {
  const denied = new Set(opts.deniedTools ?? []);
  const names: string[] = [];
  if ((!opts.unattended || opts.isAsyncChild) && !denied.has("ask")) {
    names.push("ask");
  }
  if (!opts.unattended && !denied.has("suggest_replies")) {
    names.push("suggest_replies");
  }
  return names;
}

// Single source of truth for per-strategy, per-phase mounted tools and system instructions
// (shared by live strategy execution and prompt preview).
export function describeStrategyPhase(
  strategy: string,
  requestedPhase: string | undefined,
  opts: { unattended: boolean; isAsyncChild?: boolean; deniedTools?: readonly string[] },
): StrategyPhaseSpec {
  const interactionTools = resolveInteractionTools(opts);

  if (strategy === "supervisor") {
    return {
      phase: "default",
      availablePhases: ["default"],
      includeProviderTools: true,
      includeCoeditTools: true,
      strategyTools: [
        "delegate",
        "delegate_parallel",
        "handoff",
        "update_plan",
        ...interactionTools,
      ],
    };
  }

  if (strategy === "plan_execute") {
    const availablePhases: readonly StrategyPhase[] = ["planning", "execution", "synthesis"];
    const phase: StrategyPhase =
      requestedPhase === "execution" || requestedPhase === "synthesis"
        ? requestedPhase
        : "planning";
    if (phase === "planning") {
      return {
        phase,
        availablePhases,
        includeProviderTools: false,
        includeCoeditTools: false,
        strategyTools: ["submit_plan", ...interactionTools],
        extraSystemInstruction: PLAN_EXECUTE_PLANNING_INSTRUCTION,
      };
    }
    if (phase === "synthesis") {
      return {
        phase,
        availablePhases,
        includeProviderTools: false,
        includeCoeditTools: false,
        strategyTools: [...interactionTools],
        extraSystemInstruction: PLAN_EXECUTE_SYNTHESIS_INSTRUCTION,
      };
    }
    return {
      phase: "execution",
      availablePhases,
      includeProviderTools: true,
      includeCoeditTools: true,
      strategyTools: [...interactionTools],
    };
  }

  return {
    phase: "default",
    availablePhases: ["default"],
    includeProviderTools: true,
    includeCoeditTools: true,
    strategyTools: [...interactionTools],
  };
}

export function buildHumanInteractionTools(
  ctx: RunContext,
  store: KernelStore,
  deniedTools?: readonly string[],
): ToolSet {
  const isAsyncChild = ctx.task.parentTaskId !== null && ctx.task.deliveryMode === "notify";
  const allowed = new Set(
    describeStrategyPhase("react", "default", {
      unattended: ctx.unattended,
      isAsyncChild,
      deniedTools,
    }).strategyTools,
  );
  const tools: ToolSet = {};

  if (allowed.has("ask")) {
    tools.ask = tool({
      description:
        "Suspend the current task and wait for the user's answer when the task genuinely cannot continue without it. Use kind='choice' for options, kind='question' for free-text input, or kind='form' with an A2UI v1.0 surface payload for structured multi-field forms. For optional next-step suggestions at the end of a reply, use suggest_replies instead.",
      inputSchema: z.object({
        kind: z.enum(["choice", "question", "form"]),
        question: z.string().min(1).describe("The question or prompt to show the user"),
        title: z.string().optional().describe("Short card title (defaults to the question)"),
        options: z
          .array(
            z.object({
              label: z.string().min(1),
              value: z.string().optional(),
              description: z.string().optional(),
            }),
          )
          .optional()
          .describe("Selectable options (required when kind='choice')"),
        multiple: z.boolean().optional().describe("Allow selecting multiple options (choice only)"),
        allowOther: z
          .boolean()
          .optional()
          .describe("Allow a custom free-text 'Other' option (choice only)"),
        placeholder: z.string().optional().describe("Input placeholder text (question only)"),
        a2ui: z
          .object({
            messages: z.array(z.record(z.string(), z.unknown())).min(1),
          })
          .optional()
          .describe("A2UI v1.0 messages for kind='form'"),
      }),
      execute: async (input, opts) => {
        if (input.kind === "choice" && (!input.options || input.options.length === 0)) {
          return toolError("INVALID_ARGUMENT", "ask(kind='choice') requires at least one option.", {
            hint: "Pass a non-empty options array with { label, value?, description? } entries, or use kind='question'.",
          });
        }
        const title = input.title?.trim() || input.question.trim().slice(0, 60);
        let payload: Record<string, unknown>;
        if (input.kind === "form") {
          if (!input.a2ui?.messages?.length) {
            return toolError(
              "INVALID_ARGUMENT",
              "ask(kind='form') requires a2ui.messages with A2UI v1.0 form components.",
            );
          }
          const checked = validateA2uiMessages(input.a2ui.messages, A2UI_CHAT_FORM_SET, {
            fallbackSurfaceId: "form",
          });
          if (!checked.ok) {
            return toolError("INVALID_ARGUMENT", checked.errors.join("\n"));
          }
          payload = {
            question: input.question,
            a2ui: {
              specVersion: A2UI_SPEC_VERSION,
              surfaceId: checked.surfaceId,
              catalogId: NANGO_A2UI_CATALOG_ID,
              messages: checked.messages,
            },
          };
        } else if (input.kind === "choice") {
          payload = {
            question: input.question,
            options: input.options!,
            ...(input.multiple !== undefined ? { multiple: input.multiple } : {}),
            ...(input.allowOther !== undefined ? { allowOther: input.allowOther } : {}),
          };
        } else {
          payload = {
            question: input.question,
            ...(input.placeholder ? { placeholder: input.placeholder } : {}),
          };
        }
        return ctx.primitives.ask({
          kind: input.kind,
          title,
          payload,
          toolCallId: opts.toolCallId,
        });
      },
    });
  }

  if (allowed.has("suggest_replies")) {
    tools.suggest_replies = tool({
      description:
        "Offer clickable follow-up reply suggestions under your final message without suspending the conversation. The user can click a chip or ignore them and type anything else.",
      inputSchema: z.object({
        options: z
          .array(
            z.object({
              label: z.string().min(1),
              value: z.string().optional(),
            }),
          )
          .min(1)
          .max(8),
        multiple: z.boolean().optional(),
      }),
      execute: async ({ options, multiple }) => {
        const payload = {
          options,
          ...(multiple !== undefined ? { multiple } : {}),
        };
        const evt = store.appendRunEvent(
          ctx.run.id,
          ctx.run.stepCursor + 1,
          "ui.suggestions",
          payload,
        );
        ctx.emit({
          type: "ui.suggestions",
          runId: ctx.run.id,
          taskId: ctx.task.id,
          sessionId: ctx.sessionId,
          userId: ctx.userId,
          stepNo: evt.stepNo,
          seq: evt.seq,
          timestamp: evt.createdAt,
          payload,
        });
        return { offered: options.length };
      },
    });
  }

  return tools;
}
