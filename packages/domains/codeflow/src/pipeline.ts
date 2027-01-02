// Single shared Codeflow execution pipeline (parse -> resolve inputs -> QuickJS -> assemble).
import type { CodeflowMeta, CodeflowRunResult } from "@nango/shared";
import { assembleCodeflowOutput } from "./assembler.js";
import { parseCodeflowSource, resolveCodeflowInputs } from "./parser.js";
import {
  executeCodeflowScript,
  type CodeflowHostBridges,
  type CodeflowRuntimeOptions,
} from "./runtime.js";

export interface RunCodeflowPipelineOptions {
  code: string;
  titleOverride?: string;
  inputs?: Record<string, unknown>;
  bridges: CodeflowHostBridges;
  runtime?: CodeflowRuntimeOptions;
}

export interface RunCodeflowPipelineOutput {
  meta: CodeflowMeta;
  result: CodeflowRunResult;
}

export async function runCodeflowPipeline(
  opts: RunCodeflowPipelineOptions,
): Promise<RunCodeflowPipelineOutput> {
  const parsed = await parseCodeflowSource(opts.code);
  const resolvedInputs = resolveCodeflowInputs(parsed.meta, opts.inputs);
  const execOut = await executeCodeflowScript(
    opts.code,
    resolvedInputs,
    opts.bridges,
    opts.runtime,
  );
  const { blocks, summary } = await assembleCodeflowOutput({
    results: execOut.results,
    view: parsed.view,
    steps: execOut.steps,
    durationMs: execOut.durationMs,
    userId: opts.bridges.userId,
    parquetCache: opts.bridges.parquetCache,
  });

  return {
    meta: parsed.meta,
    result: {
      runId: opts.bridges.runId,
      title: opts.titleOverride ?? parsed.meta.title,
      inputs: resolvedInputs,
      blocks,
      steps: execOut.steps,
      summary,
      durationMs: execOut.durationMs,
    },
  };
}
