"use client";

/**
 * A2uiBlockRenderer — renders an `A2uiBlock` inside Outcomes or saved
 * Artifact detail views using CopilotKit's native `standardUI` and
 * `SurfaceView` (backed by `recharts` for `Chart` components).
 *
 * Supplies a local `GenerativeUIRuntimeContext` backed by an isolated
 * `GenerativeUISurfaceManager`, so surfaces render reliably even when
 * outside `CopilotKitProvider` (e.g. `/artifacts/[id]` or when the active
 * agent has `generativeUiEnabled = false`) with zero coupling to ECharts.
 */

import { useMemo, useState, type ReactElement } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTheme } from "next-themes";
import {
  createGenerativeUIDispatcher,
  GenerativeUISurfaceManager,
} from "@copilotkit/core/generative-ui";
import {
  createGenerativeUI,
  standardUI,
} from "@copilotkit/react-core/v2/generative-ui";
import {
  GenerativeUIRuntimeContext,
  SurfaceView,
} from "@copilotkit/react-core/v2/generative-ui/native";
import {
  DARK_THEME,
  GenerativeUIError,
  STANDARD_CATALOG_ID,
} from "@copilotkit/shared/generative-ui";
import type { A2uiBlock } from "@/store/outcome-store";

interface Props {
  block: A2uiBlock;
  size?: "compact" | "large";
}

function resolveCatalogForSurface(catalogId: string) {
  if (!catalogId || catalogId === STANDARD_CATALOG_ID) {
    return standardUI;
  }
  return createGenerativeUI({
    id: catalogId,
    extends: [standardUI],
    components: {},
  });
}

export function A2uiBlockRenderer({ block, size = "compact" }: Props): ReactElement {
  const { resolvedTheme } = useTheme();
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const theme = resolvedTheme === "dark" ? DARK_THEME : undefined;

  const { runtime, surface } = useMemo(() => {
    const ui = resolveCatalogForSurface(block.surface.catalogId);
    const manager = new GenerativeUISurfaceManager(ui);
    manager.ingest("outcome", undefined, block.surface);
    const managed =
      manager.getSurface("outcome", block.surface.surfaceId) ??
      manager.getFailedSurface("outcome", block.surface.surfaceId);
    const dispatcher = createGenerativeUIDispatcher({
      getDeclared: () => ui.functions,
    });
    const rt: React.ContextType<typeof GenerativeUIRuntimeContext> = {
      manager,
      dispatcher,
      ui,
      transport: "tool",
      config: { ui },
      theme,
      forwardEvent: async () => ({
        ok: false,
        error: new GenerativeUIError(
          "handler_failed",
          "Outcomes and saved artifacts are read-only.",
        ),
      }),
      reportError: (info) => {
        console.warn("[A2uiBlockRenderer]", info);
      },
    };
    return { runtime: rt, surface: managed };
  }, [block.surface, theme]);

  if (!surface || surface.failed) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
        Unable to render A2UI surface ({block.surface.surfaceId}).
      </div>
    );
  }

  const rejectedItems = [
    ...block.surface.rejected.map((item) => ({ source: "server" as const, ...item })),
    ...surface.clientRejected.map((item) => ({ source: "client" as const, ...item })),
  ];
  const heightClass = size === "large" ? "max-h-[720px]" : "max-h-[420px]";

  return (
    <div className={`${heightClass} w-full flex flex-col overflow-y-auto space-y-2`}>
      {rejectedItems.length > 0 ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300">
          <button
            type="button"
            aria-expanded={rejectedOpen}
            onClick={() => setRejectedOpen((prev) => !prev)}
            className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left"
          >
            {rejectedOpen ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 flex-1 truncate">
              {rejectedItems.length} UI update(s) could not be rendered
              {!rejectedOpen && rejectedItems[0]?.reason
                ? `: ${rejectedItems[0].reason}`
                : ""}
            </span>
          </button>
          {rejectedOpen ? (
            <ul className="max-h-36 space-y-1 overflow-y-auto border-t border-amber-500/30 px-2.5 py-1.5 font-mono text-[11px]">
              {rejectedItems.map((item, i) => (
                <li key={`${item.source}-${item.index}-${i}`} className="break-words">
                  <span className="opacity-70">
                    #{item.index} ({item.source}):
                  </span>{" "}
                  {item.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <GenerativeUIRuntimeContext.Provider value={runtime}>
        <SurfaceView surface={surface} />
      </GenerativeUIRuntimeContext.Provider>
    </div>
  );
}
