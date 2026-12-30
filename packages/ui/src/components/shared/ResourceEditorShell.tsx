import type { FormEvent, ReactNode } from "react";
import { ArrowLeft, Save, Trash2 } from "lucide-react";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

export interface ResourceEditorDeleteConfig {
  open: boolean;
  title: string;
  description: ReactNode;
  deleting: boolean;
  onOpen: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

interface ResourceEditorShellProps {
  formId: string;
  icon: ReactNode;
  title: string;
  subtitleId?: string;
  saving: boolean;
  error: string | null;
  onBack: () => void;
  onSubmit?: (e: FormEvent) => void;
  actions?: ReactNode;
  deleteDialog?: ResourceEditorDeleteConfig;
  deleteButtonTitle?: string;
  bodyClassName?: string;
  children: ReactNode;
}

export function ResourceEditorShell({
  formId,
  icon,
  title,
  subtitleId,
  saving,
  error,
  onBack,
  onSubmit,
  actions,
  deleteDialog,
  deleteButtonTitle = "Delete",
  bodyClassName = "grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[2fr_3fr] lg:overflow-hidden",
  children,
}: ResourceEditorShellProps) {
  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            title="Back"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          {icon}
          <h1 className="truncate text-sm font-semibold">
            {title}
            {subtitleId && (
              <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                ({subtitleId})
              </span>
            )}
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-xs">
          {actions}
          <button
            type="submit"
            form={formId}
            disabled={saving}
            className="flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? "Saving…" : "Save"}</span>
          </button>
          {deleteDialog && (
            <button
              type="button"
              onClick={deleteDialog.onOpen}
              title={deleteButtonTitle}
              className="rounded-md border border-border p-1.5 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {onSubmit ? (
        <form id={formId} noValidate onSubmit={onSubmit} className={bodyClassName}>
          {children}
        </form>
      ) : (
        <div className={bodyClassName}>{children}</div>
      )}

      {deleteDialog && (
        <DeleteConfirmDialog
          open={deleteDialog.open}
          title={deleteDialog.title}
          description={deleteDialog.description}
          deleting={deleteDialog.deleting}
          onCancel={deleteDialog.onCancel}
          onConfirm={deleteDialog.onConfirm}
        />
      )}
    </main>
  );
}
