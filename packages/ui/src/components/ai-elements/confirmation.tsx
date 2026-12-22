import type { ComponentProps } from "react";
import { Check, ShieldAlert, X } from "lucide-react";
import { cn } from "../../lib/cn";

export interface ConfirmationProps extends ComponentProps<"div"> {
  title: string;
  kind?: string;
  payload?: unknown;
  resolved?: boolean;
  onApprove: () => void;
  onReject: () => void;
}

export function Confirmation({
  title,
  kind,
  payload,
  resolved = false,
  onApprove,
  onReject,
  className,
  ...props
}: ConfirmationProps) {
  return (
    <div
      className={cn(
        "w-full max-w-[90%] rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs",
        className,
      )}
      {...props}
    >
      <div className="flex items-center gap-1.5 font-medium text-amber-500 dark:text-amber-400">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{title}</span>
        {kind && (
          <span className="ml-auto rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px]">
            {kind}
          </span>
        )}
      </div>

      {payload !== undefined && (
        <pre className="mt-2 max-h-36 overflow-auto rounded border border-amber-500/20 bg-background/70 p-2 font-mono text-[11px] text-foreground/90">
          {JSON.stringify(payload, null, 2)}
        </pre>
      )}

      {resolved ? (
        <p className="mt-2 text-[11px] text-muted-foreground">Decision submitted.</p>
      ) : (
        <div className="mt-2.5 flex items-center gap-2">
          <button
            type="button"
            onClick={onApprove}
            className="flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white transition hover:bg-emerald-500"
          >
            <Check className="h-3 w-3" /> Approve
          </button>
          <button
            type="button"
            onClick={onReject}
            className="flex items-center gap-1 rounded-md bg-red-600/85 px-2.5 py-1 font-medium text-white transition hover:bg-red-500"
          >
            <X className="h-3 w-3" /> Reject
          </button>
        </div>
      )}
    </div>
  );
}
