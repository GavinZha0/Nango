import type { CopilotKitMessageFilter } from "@/lib/copilot/client";

/**
 * Client-side message filter for external backend agents (which own their own
 * conversation memory). Sends only the latest user message and any trailing
 * messages (e.g. continuation tool results) over the wire while leaving the
 * rendered UI transcript untouched. CopilotKit automatically repairs any split
 * tool-call pairs after filtering.
 */
export const filterBackendMessages: CopilotKitMessageFilter = (messages) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      return i > 0 ? messages.slice(i) : messages;
    }
  }
  return messages;
};
