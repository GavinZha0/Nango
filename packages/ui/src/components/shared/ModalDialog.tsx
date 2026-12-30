import type { FormEvent, ReactNode } from "react";
import { X } from "lucide-react";

interface ModalDialogProps {
  title: string;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
  saving?: boolean;
  error?: string | null;
  maxWidthClass?: string;
  formClassName?: string;
  footer?: ReactNode;
  children: ReactNode;
}

export function ModalDialog({
  title,
  onClose,
  onSubmit,
  saving = false,
  error,
  maxWidthClass = "max-w-lg",
  formClassName = "space-y-3.5 px-5 py-4 text-xs",
  footer,
  children,
}: ModalDialogProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        className={`w-full ${maxWidthClass} rounded-xl border border-border bg-background shadow-xl`}
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form noValidate onSubmit={onSubmit} className={formClassName}>
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          {children}

          {footer ?? (
            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
