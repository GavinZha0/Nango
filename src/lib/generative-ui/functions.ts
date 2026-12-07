"use client";

/**
 * Shared Nango local functions callable directly from A2UI surface buttons
 * without an LLM round-trip. Mounted on both the live CopilotKit dispatcher
 * (`ChatPanel`) and the standalone `A2uiBlockRenderer` snapshot dispatcher.
 */

import { toast } from "sonner";
import { z } from "zod";
import type { GenerativeUIDispatcher } from "@copilotkit/core/generative-ui";
import type { GenerativeUIFunctionDefinition } from "@copilotkit/react-core/v2/generative-ui";

export const copyToClipboardArgsSchema = z.object({
  text: z.string().min(1).describe("The text content to copy to the clipboard."),
  label: z
    .string()
    .optional()
    .describe("Optional short label shown in the confirmation toast, e.g. 'SQL query'."),
});

export const NANGO_A2UI_FUNCTIONS = {
  copyToClipboard: {
    description:
      "Copy a text snippet (such as SQL, code, IDs, or summary text) to the user's clipboard and show a toast notification.",
    parameters: copyToClipboardArgsSchema,
  },
} satisfies Record<string, GenerativeUIFunctionDefinition>;

export type NangoA2UiFunctionName = keyof typeof NANGO_A2UI_FUNCTIONS;

async function handleCopyToClipboard(
  args: z.infer<typeof copyToClipboardArgsSchema>,
): Promise<{ copied: boolean }> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    toast.error("Clipboard access is unavailable in this browser context.");
    return { copied: false };
  }
  await navigator.clipboard.writeText(args.text);
  const label = args.label?.trim();
  toast.success(label ? `Copied ${label} to clipboard` : "Copied to clipboard");
  return { copied: true };
}

/**
 * Mount all Nango A2UI local function handlers onto `dispatcher`.
 * Returns a cleanup callback that unregisters every mounted handler.
 */
export function registerNangoA2UiFunctions(
  dispatcher: GenerativeUIDispatcher,
): () => void {
  const unsubscribers = [
    dispatcher.register("copyToClipboard", {
      current: (args) =>
        handleCopyToClipboard(args as z.infer<typeof copyToClipboardArgsSchema>),
    }),
  ];
  return () => {
    for (const unsub of unsubscribers) unsub();
  };
}
