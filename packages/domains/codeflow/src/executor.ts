// Kernel Executor for deterministic Codeflow tasks with single-flight cancellation and BlobStore persistence.
import type { DataSourceAuthMaterial, ParquetSlotCache } from "@nango/domain-datasource";
import type { ISandboxAdapter } from "@nango/domain-sandbox";
import type { BlobStore } from "@nango/kernel";
import {
  NangoError,
  type CanonicalEvent,
  type CodeflowRunResult,
  type CodeflowTaskInput,
  type DataSourceConfig,
  type Executor,
  type ExecutorCapabilities,
  type RunContext,
  type RunOutcome,
} from "@nango/shared";
import { assembleCodeflowOutput } from "./assembler.js";
import { parseCodeflowSource, resolveCodeflowInputs } from "./parser.js";
import { executeCodeflowScript, type CodeflowMcpCallResult } from "./runtime.js";

export interface CodeflowExecutorOptions {
  getDataSources: () => ReadonlyMap<string, DataSourceConfig>;
  resolveSharedCredential: (credentialRef: string) => DataSourceAuthMaterial | null;
  parquetCache: ParquetSlotCache;
  blobs: BlobStore;
  getSandboxAdapter: () => ISandboxAdapter;
  callReadOnlyMcp?: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<CodeflowMcpCallResult>;
  resolvePublishedCode?: (
    ref: string,
  ) => Promise<{ code: string; title: string; slug: string } | null>;
  timeoutMs?: number;
}

export class CodeflowExecutor implements Executor {
  readonly kind = "codeflow";
  private readonly opts: CodeflowExecutorOptions;
  private readonly activeByKey = new Map<string, AbortController>();
  private readonly activeByRunId = new Map<string, AbortController>();

  constructor(opts: CodeflowExecutorOptions) {
    this.opts = opts;
  }

  async discoverCapabilities(): Promise<ExecutorCapabilities> {
    return { streaming: true, asyncTasks: true, hitl: false, resume: false };
  }

  async cancel(runId: string): Promise<void> {
    const ctrl = this.activeByRunId.get(runId);
    if (ctrl) ctrl.abort("cancelled");
  }

  start(ctx: RunContext, signal: AbortSignal): AsyncGenerator<CanonicalEvent, RunOutcome> {
    const runPromise = this.execute(ctx, signal);
    const iter: AsyncGenerator<CanonicalEvent, RunOutcome> = {
      async next() {
        return { done: true, value: await runPromise };
      },
      async return(value) {
        return { done: true, value: (await value) as RunOutcome };
      },
      async throw(err) {
        throw err;
      },
      [Symbol.asyncIterator]() {
        return iter;
      },
      async [Symbol.asyncDispose]() {},
    };
    return iter;
  }

  private async execute(ctx: RunContext, signal: AbortSignal): Promise<RunOutcome> {
    const rawInput = (ctx.task.input ?? {}) as Partial<CodeflowTaskInput> & { targetId?: string };
    let code = typeof rawInput.code === "string" ? rawInput.code : "";
    let title = rawInput.title;
    let slug = rawInput.slug;

    if (!code.trim() && rawInput.targetId && this.opts.resolvePublishedCode) {
      const pub = await this.opts.resolvePublishedCode(rawInput.targetId);
      if (!pub) {
        return { status: "failed", error: `Published codeflow '${rawInput.targetId}' not found.` };
      }
      code = pub.code;
      title = title ?? pub.title;
      slug = slug ?? pub.slug;
    }

    if (!code.trim()) {
      return { status: "failed", error: "Codeflow task input requires non-empty `code`." };
    }

    // Single-flight: cancel any prior active run of the same codeflow/draft by this user.
    const flightKey = `${ctx.userId}:${slug ?? rawInput.draftId ?? ctx.task.id}`;
    const prior = this.activeByKey.get(flightKey);
    if (prior) prior.abort("superseded");

    const localCtrl = new AbortController();
    const onExtAbort = () => localCtrl.abort(signal.reason ?? "aborted");
    if (signal.aborted) return { status: "cancelled", error: "Aborted before start" };
    signal.addEventListener("abort", onExtAbort, { once: true });

    this.activeByKey.set(flightKey, localCtrl);
    this.activeByRunId.set(ctx.run.id, localCtrl);

    try {
      const parsed = await parseCodeflowSource(code);
      const resolvedInputs = resolveCodeflowInputs(parsed.meta, rawInput.inputs);

      const execOut = await executeCodeflowScript(
        code,
        resolvedInputs,
        {
          runId: ctx.run.id,
          userId: ctx.userId,
          dataSources: this.opts.getDataSources(),
          resolveSharedCredential: this.opts.resolveSharedCredential,
          parquetCache: this.opts.parquetCache,
          blobs: this.opts.blobs,
          getSandboxAdapter: this.opts.getSandboxAdapter,
          callReadOnlyMcp: this.opts.callReadOnlyMcp,
        },
        {
          timeoutMs: this.opts.timeoutMs,
          signal: localCtrl.signal,
        },
      );

      const { blocks, summary } = await assembleCodeflowOutput({
        results: execOut.results,
        view: parsed.view,
        steps: execOut.steps,
        durationMs: execOut.durationMs,
        userId: ctx.userId,
        parquetCache: this.opts.parquetCache,
      });

      const runResult: CodeflowRunResult = {
        runId: ctx.run.id,
        title: title ?? parsed.meta.title,
        inputs: resolvedInputs,
        blocks,
        steps: execOut.steps,
        summary,
        durationMs: execOut.durationMs,
      };
      const { blobRef: resultBlob } = this.opts.blobs.maybeExternalize(
        Buffer.from(JSON.stringify(runResult), "utf8"),
        "application/json",
      );

      return {
        status: "completed",
        summary: JSON.stringify({ resultBlobPath: resultBlob!.path, summary }),
      };
    } catch (err) {
      if (localCtrl.signal.aborted || (err instanceof NangoError && err.code === "ABORTED")) {
        return {
          status: "cancelled",
          error:
            localCtrl.signal.reason === "superseded"
              ? "Superseded by a newer Codeflow run."
              : "Codeflow run cancelled.",
        };
      }
      return {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      signal.removeEventListener("abort", onExtAbort);
      if (this.activeByKey.get(flightKey) === localCtrl) this.activeByKey.delete(flightKey);
      this.activeByRunId.delete(ctx.run.id);
    }
  }
}
