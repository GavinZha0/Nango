"use client";

import { Fragment, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { ChevronRight, Loader2, ShieldAlert } from "lucide-react";

import type { CopilotChatToolCallGroupProps } from "@/lib/copilot/client";
import { summarizeToolCallGroup } from "@/lib/copilot/tool-call-group";
import { cn } from "@/lib/utils";
import { useWorkspaceStore } from "@/store/workspace";

/**
 * Custom `group` slot for `CopilotChatToolCallsView` (`display="line"`).
 *
 * Replaces CopilotKit's default group to handle three Nango-specific needs:
 * 1. Auto-expand (without switching `display="separate"`) when any call in the
 *    cross-message group awaits HITL approval, keeping child cards mounted so
 *    `localConfirmed` and `expanded` state survive approval resolution.
 * 2. Count Nango structured tool failures (`wrapToolExecute` JSON envelopes)
 *    on the collapsed summary row alongside protocol `toolMessage.error`.
 * 3. Render a single call directly without a collapsible wrapper so running ->
 *    completed never flashes or remounts.
 */
export function NangoToolCallGroup({
  calls,
  renderCall,
  isActive = false,
  className,
  appearance: _appearance,
  ...rest
}: CopilotChatToolCallGroupProps): ReactElement | null {
  const pendingApprovals = useWorkspaceStore((s) => s.pendingApprovals);
  const [userOpen, setUserOpen] = useState(false);
  const bodyId = useId();
  const collapsibleRef = useRef<HTMLDivElement>(null);

  const summary = summarizeToolCallGroup(calls, isActive, pendingApprovals);
  const hasPendingApproval = summary.pendingApprovalCount > 0;
  const isOpen = hasPendingApproval || userOpen;

  useLayoutEffect(() => {
    collapsibleRef.current?.toggleAttribute("inert", !isOpen);
  }, [isOpen]);

  if (calls.length === 0) return null;

  if (calls.length === 1) {
    return (
      <div
        data-testid="copilot-tool-call-group"
        data-appearance="line"
        data-state={summary.status}
        className={cn("my-2", className)}
        {...rest}
      >
        {renderCall(calls[0])}
      </div>
    );
  }

  return (
    <div
      data-testid="copilot-tool-call-group"
      data-appearance="line"
      data-state={summary.status}
      className={cn("my-2.5", className)}
      {...rest}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={bodyId}
        onClick={() => {
          if (!hasPendingApproval) setUserOpen((prev) => !prev);
        }}
        className={cn(
          "m-0 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border-none bg-transparent p-0 py-0.5 text-sm text-muted-foreground transition-colors focus-visible:outline-2 focus-visible:outline-ring",
          hasPendingApproval ? "cursor-default" : "cursor-pointer hover:text-foreground",
        )}
      >
        {hasPendingApproval ? (
          <>
            <ShieldAlert
              aria-hidden
              className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            />
            <span className="shrink-0 font-medium text-amber-600 dark:text-amber-400">
              {summary.pendingApprovalCount > 1
                ? `${summary.pendingApprovalCount} approvals required`
                : "Approval required"}
            </span>
            <span className="min-w-0 truncate font-mono text-xs opacity-70">
              {summary.namesLabel}
            </span>
          </>
        ) : summary.current ? (
          <>
            <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span className="shrink-0 font-medium">
              Running {summary.current.toolCall.function.name}
            </span>
            {summary.currentPreview && (
              <span className="min-w-0 truncate font-mono text-xs opacity-70">
                {summary.currentPreview}
              </span>
            )}
            {summary.failedCount > 0 && (
              <span className="shrink-0 font-medium text-destructive">
                · {summary.failedCount} failed
              </span>
            )}
          </>
        ) : (
          <>
            <span className="shrink-0 font-medium">Used {calls.length} tools</span>
            <span className="min-w-0 truncate font-mono text-xs opacity-70">
              {summary.namesLabel}
            </span>
            {summary.failedCount > 0 && (
              <span className="shrink-0 font-medium text-destructive">
                · {summary.failedCount} failed
              </span>
            )}
          </>
        )}
        {!hasPendingApproval && (
          <ChevronRight
            aria-hidden
            className={cn(
              "h-3.5 w-3.5 shrink-0 transition-transform duration-200",
              isOpen && "rotate-90",
            )}
          />
        )}
      </button>

      <div
        ref={collapsibleRef}
        id={bodyId}
        className="grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none"
        style={{ gridTemplateRows: isOpen ? "1fr" : "0fr" }}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="mt-1 ml-1 border-l-2 border-border py-0.5 pl-3">
            {calls.map((call) => (
              <Fragment key={call.toolCall.id}>{renderCall(call)}</Fragment>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
