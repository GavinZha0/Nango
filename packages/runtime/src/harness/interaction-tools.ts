// Strategy tool-name resolution and human-interaction tools (ask / suggest_replies).
import type { KernelStore } from "@nango/kernel";
import { toolError, type RunContext } from "@nango/shared";
import { tool, type ToolSet } from "ai";
import { z } from "zod";

// Single source of truth for strategy-injected tool names (used by both execution and prompt preview).
export function resolveStrategyToolNames(
  strategy: string,
  opts: { unattended: boolean; isAsyncChild?: boolean; deniedTools?: readonly string[] },
): string[] {
  const denied = new Set(opts.deniedTools ?? []);
  const names: string[] = [];
  if (strategy === "supervisor") {
    names.push("delegate", "delegate_parallel", "handoff", "update_plan");
  } else if (strategy === "plan_execute") {
    names.push("submit_plan");
  }
  if ((!opts.unattended || opts.isAsyncChild) && !denied.has("ask")) {
    names.push("ask");
  }
  if (!opts.unattended && !denied.has("suggest_replies")) {
    names.push("suggest_replies");
  }
  return names;
}

export function buildHumanInteractionTools(
  ctx: RunContext,
  store: KernelStore,
  deniedTools?: readonly string[],
): ToolSet {
  const isAsyncChild = ctx.task.parentTaskId !== null && ctx.task.deliveryMode === "notify";
  const allowed = new Set(
    resolveStrategyToolNames("react", {
      unattended: ctx.unattended,
      isAsyncChild,
      deniedTools,
    }),
  );
  const tools: ToolSet = {};

  if (allowed.has("ask")) {
    tools.ask = tool({
      description:
        "Suspend the current task and wait for the user's answer when the task genuinely cannot continue without it. Use kind='choice' to present structured options or kind='question' for free-text input. For optional next-step suggestions at the end of a reply, use suggest_replies instead.",
      inputSchema: z.object({
        kind: z.enum(["choice", "question"]),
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
      }),
      execute: async (input, opts) => {
        if (input.kind === "choice" && (!input.options || input.options.length === 0)) {
          return toolError("INVALID_ARGUMENT", "ask(kind='choice') requires at least one option.", {
            hint: "Pass a non-empty options array with { label, value?, description? } entries, or use kind='question'.",
          });
        }
        const title = input.title?.trim() || input.question.trim().slice(0, 60);
        const payload =
          input.kind === "choice"
            ? {
                question: input.question,
                options: input.options!,
                ...(input.multiple !== undefined ? { multiple: input.multiple } : {}),
                ...(input.allowOther !== undefined ? { allowOther: input.allowOther } : {}),
              }
            : {
                question: input.question,
                ...(input.placeholder ? { placeholder: input.placeholder } : {}),
              };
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
