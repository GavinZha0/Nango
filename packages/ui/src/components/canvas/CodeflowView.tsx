import { useRef, useState } from "react";
import type {
  CanvasBlock,
  CodeflowBlockPayload,
  CodeflowInputSpec,
  CodeflowRunResult,
  CodeflowStep,
  CodeflowSummaryDto,
  OutcomeRendererMode,
  OutcomeRendererSurface,
} from "@nango/shared";
import {
  AlertCircle,
  CheckCircle2,
  Code2,
  Database,
  FolderUp,
  ListChecks,
  Play,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import { api } from "../../lib/api";
import { useCanvasStore } from "../../store/canvas";
import { BlockList } from "./BlockList";
import { CodeView } from "./CodeView";
import { PublishCodeflowDialog } from "./PublishCodeflowDialog";

export interface CodeflowViewProps {
  payload: CodeflowBlockPayload;
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
  itemId?: string;
  publishedRef?: { group: string; slug: string };
  onRunComplete?: (result: CodeflowRunResult) => void;
}

type TabId = "result" | "code" | "steps";

function StepIcon({ kind }: { kind: CodeflowStep["kind"] }) {
  if (kind === "sql") return <Database className="h-3.5 w-3.5 text-sky-500" />;
  if (kind === "python") return <Terminal className="h-3.5 w-3.5 text-amber-500" />;
  return <Wrench className="h-3.5 w-3.5 text-violet-500" />;
}

export function CodeflowView({
  payload,
  surface,
  mode,
  itemId,
  publishedRef,
  onRunComplete,
}: CodeflowViewProps) {
  const sessionId = useCanvasStore((s) => s.sessionId);
  const revision = useCanvasStore(
    (s) => s.items.find((it) => it.id === (itemId ?? payload.draftId))?.revision ?? 1,
  );
  const [tab, setTab] = useState<TabId>(payload.blocks?.length ? "result" : "code");
  const [inputs, setInputs] = useState<Record<string, unknown>>(() => ({ ...payload.inputs }));
  const [running, setRunning] = useState(false);
  const [manualRun, setManualRun] = useState<{
    forRevision: number;
    blocks: CanvasBlock[];
    steps: CodeflowStep[];
  } | null>(null);
  const [manualError, setManualError] = useState<{ forRevision: number; message: string } | null>(
    null,
  );
  const [publishOpen, setPublishOpen] = useState(false);
  const [published, setPublished] = useState<CodeflowSummaryDto | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const hasCurrentManual = manualRun !== null && manualRun.forRevision === revision;
  const activeBlocks = hasCurrentManual ? manualRun.blocks : payload.blocks;
  const activeSteps = hasCurrentManual ? manualRun.steps : (payload.steps ?? []);
  const activeError =
    manualError && manualError.forRevision === revision
      ? manualError.message
      : (payload.error ?? null);
  const inputSpecs = Object.entries(payload.meta?.inputs ?? {});
  const isLive = mode === "live";

  async function handleRun() {
    if (!isLive) return;
    if (!publishedRef && !sessionId) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunning(true);
    setManualError(null);
    const runRev = revision;
    try {
      const reqBody = publishedRef
        ? { group: publishedRef.group, slug: publishedRef.slug, inputs }
        : { sessionId: sessionId!, itemId: itemId ?? payload.draftId, revision, inputs };
      const res = await api.runCodeflow(reqBody, ctrl.signal);
      setManualRun({ forRevision: runRev, blocks: res.blocks, steps: res.steps });
      setTab("result");
      onRunComplete?.(res);
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setManualError({
          forRevision: runRev,
          message: err instanceof Error ? err.message : "Codeflow run failed.",
        });
      }
    } finally {
      setRunning(false);
      if (abortRef.current === ctrl) abortRef.current = null;
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  function renderInputField(key: string, spec: CodeflowInputSpec) {
    const val = inputs[key];
    const baseCls =
      "h-7 rounded-md border border-input bg-background px-2 text-xs outline-none focus:border-ring";

    if (spec.type === "enum") {
      return (
        <select
          value={String(val ?? spec.default ?? "")}
          onChange={(e) => setInputs((prev) => ({ ...prev, [key]: e.target.value }))}
          className={baseCls}
        >
          {(spec.options ?? []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      );
    }
    if (spec.type === "multiEnum") {
      const selected = Array.isArray(val)
        ? val.map(String)
        : Array.isArray(spec.default)
          ? spec.default.map(String)
          : [];
      return (
        <div className="flex flex-wrap gap-1">
          {(spec.options ?? []).map((opt) => {
            const checked = selected.includes(opt);
            return (
              <button
                key={opt}
                type="button"
                onClick={() => {
                  const next = checked ? selected.filter((x) => x !== opt) : [...selected, opt];
                  setInputs((prev) => ({ ...prev, [key]: next }));
                }}
                className={`h-7 rounded-md border px-2 text-xs transition ${
                  checked
                    ? "border-primary bg-primary/15 font-medium text-primary"
                    : "border-input bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                {opt}
              </button>
            );
          })}
        </div>
      );
    }
    if (spec.type === "dateRange") {
      const pair = Array.isArray(val) ? val : Array.isArray(spec.default) ? spec.default : ["", ""];
      return (
        <div className="flex items-center gap-1">
          <input
            type="date"
            value={String(pair[0] ?? "")}
            onChange={(e) =>
              setInputs((prev) => ({ ...prev, [key]: [e.target.value, pair[1] ?? ""] }))
            }
            className={baseCls}
          />
          <span className="text-[11px] text-muted-foreground">–</span>
          <input
            type="date"
            value={String(pair[1] ?? "")}
            onChange={(e) =>
              setInputs((prev) => ({ ...prev, [key]: [pair[0] ?? "", e.target.value] }))
            }
            className={baseCls}
          />
        </div>
      );
    }
    if (spec.type === "date") {
      return (
        <input
          type="date"
          value={String(val ?? spec.default ?? "")}
          onChange={(e) => setInputs((prev) => ({ ...prev, [key]: e.target.value }))}
          className={baseCls}
        />
      );
    }
    if (spec.type === "number") {
      return (
        <input
          type="number"
          value={val !== undefined ? String(val) : String(spec.default ?? "")}
          onChange={(e) =>
            setInputs((prev) => ({
              ...prev,
              [key]: e.target.value === "" ? undefined : Number(e.target.value),
            }))
          }
          className={`${baseCls} w-24`}
        />
      );
    }
    return (
      <input
        type="text"
        value={String(val ?? spec.default ?? "")}
        onChange={(e) => setInputs((prev) => ({ ...prev, [key]: e.target.value }))}
        className={`${baseCls} w-32`}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2">
        <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5 text-xs">
          {(
            [
              { id: "result", label: "Result", icon: CheckCircle2 },
              { id: "code", label: "Code", icon: Code2 },
              { id: "steps", label: `Steps (${activeSteps.length})`, icon: ListChecks },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition ${
                tab === id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Icon className="h-3 w-3" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {isLive && (
          <div className="flex items-center gap-1.5">
            {running ? (
              <button
                type="button"
                onClick={handleCancel}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/20"
              >
                <Square className="h-3 w-3" />
                <span>Cancel</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleRun()}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <Play className="h-3 w-3" />
                <span>Run</span>
              </button>
            )}
            {!publishedRef && sessionId && (
              <button
                type="button"
                onClick={() => setPublishOpen(true)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-accent"
              >
                <FolderUp className="h-3 w-3" />
                <span>
                  {published
                    ? `Saved v${published.version}`
                    : payload.publishedVersion
                      ? `Published v${payload.publishedVersion}`
                      : "Save to Codeflows"}
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      {tab === "result" && (
        <div className="min-h-0 flex-1 space-y-3 overflow-auto">
          {inputSpecs.length > 0 && isLive && (
            <div className="flex flex-wrap items-end gap-2.5 rounded-lg border border-border/80 bg-muted/20 p-2.5">
              {inputSpecs.map(([key, spec]) => (
                <label key={key} className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                  <span>{spec.label}</span>
                  {renderInputField(key, spec)}
                </label>
              ))}
            </div>
          )}

          {activeError && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-pre-wrap">{activeError}</span>
            </div>
          )}

          {activeBlocks && activeBlocks.length > 0 ? (
            <BlockList
              blocks={activeBlocks}
              surface={surface}
              mode={mode}
              itemId={itemId}
              title={payload.title}
            />
          ) : (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {running
                ? "Running codeflow…"
                : "Click Run to execute this codeflow and view results."}
            </div>
          )}
        </div>
      )}

      {tab === "code" && (
        <div className="min-h-0 flex-1 overflow-auto">
          <CodeView
            code={payload.code}
            maxHeightClass={
              surface === "maximized" || surface === "viewer" ? "max-h-none" : "max-h-full"
            }
          />
        </div>
      )}

      {tab === "steps" && (
        <div className="min-h-0 flex-1 space-y-1.5 overflow-auto">
          {activeSteps.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              No execution steps recorded yet.
            </div>
          ) : (
            activeSteps.map((step) => (
              <div
                key={step.stepId}
                className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/20 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <StepIcon kind={step.kind} />
                  <span className="font-mono text-[11px] font-medium text-foreground">
                    {step.stepId}
                  </span>
                  <span className="truncate text-muted-foreground">{step.label}</span>
                  {step.inputRefs.length > 0 && (
                    <span className="font-mono text-[10px] text-muted-foreground">
                      ← {step.inputRefs.join(", ")}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-muted-foreground">
                  {step.rowCount !== undefined && (
                    <span>{step.rowCount.toLocaleString()} rows</span>
                  )}
                  <span>{step.durationMs}ms</span>
                  <span
                    className={
                      step.status === "ok"
                        ? "rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-600 dark:text-emerald-400"
                        : "rounded bg-destructive/15 px-1.5 py-0.5 text-destructive"
                    }
                  >
                    {step.status}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {publishOpen && sessionId && (
        <PublishCodeflowDialog
          sessionId={sessionId}
          itemId={itemId ?? payload.draftId}
          revision={revision}
          defaultTitle={payload.title}
          defaultGroup={payload.fromGroup}
          defaultSlug={payload.fromSlug}
          onClose={() => setPublishOpen(false)}
          onPublished={(cf) => setPublished(cf)}
        />
      )}
    </div>
  );
}
