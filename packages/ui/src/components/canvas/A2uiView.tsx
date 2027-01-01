// Thin wrapper over @a2ui/react v1.0 surface renderer with live/snapshot modes and error diagnostics.
import { useEffect, useRef, useState } from "react";
import {
  A2uiSurface,
  MarkdownComponentContext,
  type MarkdownComponentProps,
  type ReactCatalogComponent,
} from "@a2ui/react";
import {
  MessageProcessor,
  basicCatalog,
  type ActionPayload,
  type ProcessableMessage,
  type SurfaceModel,
} from "@a2ui/web_core/v1_0";
import type { A2uiBlockPayload, OutcomeRendererMode, OutcomeRendererSurface } from "@nango/shared";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { MessageResponse } from "../ai-elements/message";
import { A2uiDisplayContext, getNangoA2uiCatalog } from "./a2ui-catalog";

export interface A2uiActionEvent {
  name: string;
  context?: Record<string, unknown>;
}

export interface A2uiViewProps {
  payload: A2uiBlockPayload;
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
  onAction?: (action: A2uiActionEvent) => void;
}

function A2uiMarkdown({ markdown }: MarkdownComponentProps) {
  return <MessageResponse>{markdown}</MessageResponse>;
}

export default function A2uiView({ payload, surface, mode, onAction }: A2uiViewProps) {
  const [diagOpen, setDiagOpen] = useState(false);
  const [viewState, setViewState] = useState<{
    surfaceModel: SurfaceModel<ReactCatalogComponent> | null;
    diagnostics: string[];
  }>({ surfaceModel: null, diagnostics: [] });

  const onActionRef = useRef(onAction);
  const modeRef = useRef(mode);

  useEffect(() => {
    onActionRef.current = onAction;
    modeRef.current = mode;
  }, [onAction, mode]);

  useEffect(() => {
    const errors: string[] = (payload.rejected ?? []).map((r) => `#${r.index}: ${r.reason}`);
    const nangoCatalog = getNangoA2uiCatalog();
    const proc = new MessageProcessor<ReactCatalogComponent>(
      [nangoCatalog, basicCatalog as unknown as typeof nangoCatalog],
      (action: ActionPayload) => {
        if (modeRef.current !== "live") return;
        onActionRef.current?.({
          name: action.name,
          context:
            action.context && typeof action.context === "object"
              ? (action.context as Record<string, unknown>)
              : undefined,
        });
      },
      {
        version: "v1.0",
        reportErrorsOnly: true,
        errorHandler: (err) => {
          const msg =
            (err as { error?: { message?: string } })?.error?.message ?? JSON.stringify(err);
          errors.push(msg);
        },
      },
    );

    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
      proc.processMessages(payload.messages as unknown as ProcessableMessage[]);
    }

    const model =
      proc.model.getSurface(payload.surfaceId) ?? [...proc.model.surfacesMap.values()][0] ?? null;

    setViewState({ surfaceModel: model, diagnostics: errors });

    return () => {
      proc.dispose();
    };
  }, [payload]);

  return (
    <div className="space-y-2">
      {viewState.diagnostics.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
          <button
            type="button"
            onClick={() => setDiagOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 text-left font-medium"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {viewState.diagnostics.length} A2UI warning
              {viewState.diagnostics.length === 1 ? "" : "s"}
            </span>
            <ChevronDown
              className={`ml-auto h-3.5 w-3.5 transition-transform ${diagOpen ? "rotate-180" : ""}`}
            />
          </button>
          {diagOpen && (
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4 font-mono text-[10px]">
              {viewState.diagnostics.map((d, idx) => (
                <li key={idx}>{d}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {viewState.surfaceModel ? (
        <A2uiDisplayContext.Provider value={{ surface, mode }}>
          <MarkdownComponentContext.Provider value={A2uiMarkdown}>
            <div className={mode === "snapshot" ? "a2ui-snapshot" : undefined}>
              <A2uiSurface surface={viewState.surfaceModel} />
            </div>
          </MarkdownComponentContext.Provider>
        </A2uiDisplayContext.Provider>
      ) : (
        <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
          Loading A2UI surface <code className="font-mono">{payload.surfaceId}</code>…
        </div>
      )}
    </div>
  );
}
