/**
 * Client-side vendor barrel for `@copilotkit/react-core/v2`.
 */

"use client";

export {
  CopilotKitCoreErrorCode,
  CopilotKitProvider,
  CopilotChat,
  CopilotChatInput,
  CopilotChatView,
  CopilotChatAssistantMessage,
  CopilotChatUserMessage,
  CopilotChatReasoningMessage,
  CopilotChatToolCallsView,
  useCopilotKit,
  useAgent,
  useAgentContext,
  useConfigureSuggestions,
  useFrontendTool,
  useHumanInTheLoop,
  useInterrupt,
  useDefaultRenderTool,
  useRenderTool,
} from "@copilotkit/react-core/v2";

export type {
  AttachmentsConfig,
  CopilotChatAssistantMessageProps,
  CopilotChatInputProps,
  CopilotChatViewProps,
  CopilotChatUserMessageProps,
  CopilotChatReasoningMessageProps,
  CopilotChatToolCallGroupProps,
  CopilotChatToolCallsViewProps,
  CopilotKitMessageFilter,
  FrontendToolHandlerContext,
  Interrupt,
  InterruptCancelFn,
  InterruptRenderProps,
  InterruptResolveFn,
  ReactActivityMessageRenderer,
  UseInterruptConfig,
} from "@copilotkit/react-core/v2";

import { useAgent } from "@copilotkit/react-core/v2";

/**
 * Resolved per-thread agent instance returned by `useAgent`.
 * Derived from the upstream hook so we don't have to reach into
 * `@ag-ui/client` for `AbstractAgent` directly.
 */
export type CopilotAgent = ReturnType<typeof useAgent>["agent"];
