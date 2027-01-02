// Agent authoring ToolProvider for Codeflow drafts (list, get, create, patch, validate, run).
import {
  assembleCodeflowOutput,
  computeCodeHash,
  executeCodeflowScript,
  parseCodeflowSource,
  resolveCodeflowInputs,
  type CodeflowMcpCallResult,
  type LocalCodeflowStore,
} from "@nango/domain-codeflow";
import type { DataSourceAuthMaterial, ParquetSlotCache } from "@nango/domain-datasource";
import { scanPythonCode, type ISandboxAdapter } from "@nango/domain-sandbox";
import type { BlobStore, KernelStore } from "@nango/kernel";
import {
  DEFAULT_USER_ID,
  createId,
  toolError,
  toolOk,
  type CanonicalEvent,
  type CapabilityGrant,
  type CanvasBlock,
  type CanvasUpsertPayload,
  type CodeflowBlockPayload,
  type DataSourceConfig,
  type PromptBlock,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { z } from "zod";
import { applyHtmlEdits, summarizeBlocks } from "./canvas/helpers.js";

const CreateCodeflowSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  code: z.string().min(1).optional(),
  fromSlug: z.string().min(1).optional(),
});

const PatchCodeflowSchema = z.object({
  draftId: z.string().min(1),
  edits: z
    .array(
      z.object({
        find: z.string().min(1),
        replace: z.string(),
      }),
    )
    .min(1)
    .max(50),
});

const ValidateCodeflowSchema = z.object({
  draftId: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
});

const RunCodeflowSchema = z.object({
  draftId: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
});

const GetCodeflowSchema = z.object({
  slug: z.string().min(1),
});

export interface CodeflowToolProviderOptions {
  store: KernelStore;
  blobs: BlobStore;
  codeflows: LocalCodeflowStore;
  parquetCache: ParquetSlotCache;
  getDataSources: () => ReadonlyMap<string, DataSourceConfig>;
  resolveSharedCredential: (credentialRef: string) => DataSourceAuthMaterial | null;
  getSandboxAdapter: () => ISandboxAdapter;
  callReadOnlyMcp?: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<CodeflowMcpCallResult>;
  emitEvent: (event: CanonicalEvent) => void;
}

function buildNangoDtsPrompt(boundDataSourceIds: readonly string[]): string {
  const dsUnion =
    boundDataSourceIds.length > 0
      ? boundDataSourceIds.map((id) => JSON.stringify(id)).join(" | ")
      : "string";
  return [
    "## Codeflow Authoring (`*.codeflow.js`)",
    "Author deterministic, zero-LLM, read-only data workflows as drafts in Canvas (`create_codeflow` → `validate_codeflow` → `run_codeflow` → `patch_codeflow`). Never write `codeflows/` with file tools; the user publishes drafts via **Save to Codeflows**.",
    "```ts",
    `type DataSourceId = ${dsUnion};`,
    "interface TableData { kind: 'table'; storage: 'inline' | 'dataset'; complete: true; schema: { name: string; type?: string }[]; rowCount: number; rows?: Record<string, unknown>[]; datasetRef?: string }",
    "interface NangoRuntime {",
    "  sql(source: DataSourceId, sql: string, params?: Record<string, unknown>): Promise<TableData>;",
    "  python(spec: { datasets?: Record<string, TableData>; params?: Record<string, unknown>; code: string }): Promise<{ values: Record<string, unknown>; tables: Record<string, TableData>; charts: Record<string, unknown>; images: Record<string, unknown> }>;",
    "  mcp(toolName: string, args?: Record<string, unknown>): Promise<unknown>;",
    "  echarts(option: Record<string, unknown>): { kind: 'chart'; engine: 'echarts'; option: Record<string, unknown> };",
    "  emptyTable(columns: string[]): TableData;",
    "}",
    "```",
    "Export `meta = { title, description?, inputs? }`, optional `view` (A2UI display components), and `export async function run(inputs, nango) { return { ... }; }`. Omit `view` to use auto-layout. Use named `:param` bindings in SQL (never string interpolation). Intermediate data is always complete (never truncated); UI DataTable displays the first 300 rows with full CSV export.",
  ].join("\n");
}

function scanReferencedDataSources(code: string): string[] {
  const ids = new Set<string>();
  const re = /nango\.sql\(\s*["'`]([^"'`]+)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) ids.add(m[1]);
  }
  return [...ids];
}

export class CodeflowToolProvider implements ToolProvider {
  readonly namespace = "codeflow";
  private readonly opts: CodeflowToolProviderOptions;

  constructor(opts: CodeflowToolProviderOptions) {
    this.opts = opts;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    if (!caps.codeflow) return [];
    return [
      {
        name: "list_codeflows",
        description: "List published shared codeflows (group, slug, title, version).",
        inputSchema: { type: "object", properties: {} },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "get_codeflow",
        description: "Read a published codeflow's source code and metadata by slug or group/slug.",
        inputSchema: z.toJSONSchema(GetCodeflowSchema),
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "create_codeflow",
        description:
          "Create a private Canvas codeflow draft from `{ title, code }` or copy a published codeflow via `{ fromSlug }`.",
        inputSchema: z.toJSONSchema(CreateCodeflowSchema),
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "patch_codeflow",
        description:
          "Incrementally patch an existing Canvas codeflow draft using exact `{ find, replace }` edits.",
        inputSchema: z.toJSONSchema(PatchCodeflowSchema),
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "validate_codeflow",
        description:
          "Run static checks (syntax, meta.inputs, A2UI view, shared-credential data sources, Python imports) without executing queries.",
        inputSchema: z.toJSONSchema(ValidateCodeflowSchema),
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "run_codeflow",
        description:
          "Execute a codeflow draft or published slug deterministically (zero LLM calls), update its Canvas Result & Steps tabs, and return a bounded run summary.",
        inputSchema: z.toJSONSchema(RunCodeflowSchema),
        isWrite: false,
        riskLevel: "low",
      },
    ];
  }

  promptBlocks(caps: CapabilityGrant, mountedTools: ReadonlySet<string>): PromptBlock[] {
    if (!caps.codeflow || !mountedTools.has("create_codeflow")) return [];
    return [
      {
        id: "codeflow-authoring",
        slot: "outcomes",
        placement: "system",
        title: "Codeflow Authoring",
        text: buildNangoDtsPrompt(caps.dataSources ?? []),
      },
    ];
  }

  private readDraft(
    sessionId: string,
    draftId: string,
  ): {
    revision: number;
    payload: CodeflowBlockPayload;
  } | null {
    const item = this.opts.store.history.getSessionCanvasItem(sessionId, draftId);
    if (!item || item.blocks.length !== 1 || item.blocks[0]?.kind !== "codeflow") return null;
    return {
      revision: item.revision,
      payload: item.blocks[0].payload as CodeflowBlockPayload,
    };
  }

  private emitDraftUpsert(
    ctx: ToolExecContext,
    draftId: string,
    revision: number,
    payload: CodeflowBlockPayload,
  ) {
    const blocks: CanvasBlock[] = [{ blockId: "codeflow", kind: "codeflow", payload }];
    const ext = this.opts.blobs.maybeExternalize(blocks, "application/json");
    const upsertPayload: CanvasUpsertPayload = {
      itemId: draftId,
      title: payload.title,
      revision,
      blockKinds: ["codeflow"],
      ...(ext.blobRef ? { blobRef: ext.blobRef } : { blocks }),
      summary: summarizeBlocks(blocks),
      provenance: {
        sessionId: ctx.sessionId,
        taskId: ctx.taskId,
        runId: ctx.runId,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      },
    };
    const stepNo = this.opts.store.getRun(ctx.runId)?.stepCursor ?? 0;
    const ev = this.opts.store.appendRunEvent(ctx.runId, stepNo, "canvas.upsert", upsertPayload);
    this.opts.emitEvent({
      type: "canvas.upsert",
      runId: ctx.runId,
      taskId: ctx.taskId,
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      stepNo: ev.stepNo,
      seq: ev.seq,
      timestamp: ev.createdAt,
      payload: upsertPayload,
    });
  }

  private async validateCode(code: string): Promise<{
    ok: boolean;
    errors: string[];
    warnings: string[];
    parsed?: Awaited<ReturnType<typeof parseCodeflowSource>>;
  }> {
    const errors: string[] = [];
    const warnings: string[] = [];
    let parsed: Awaited<ReturnType<typeof parseCodeflowSource>> | undefined;
    try {
      parsed = await parseCodeflowSource(code);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return { ok: false, errors, warnings };
    }

    const sources = this.opts.getDataSources();
    for (const sourceId of scanReferencedDataSources(code)) {
      const ds = sources.get(sourceId);
      if (!ds || !ds.enabled) {
        errors.push(`Referenced data source '${sourceId}' does not exist or is disabled.`);
      } else if (ds.provider !== "sqlite") {
        if (!ds.credentialRef || !this.opts.resolveSharedCredential(ds.credentialRef)) {
          errors.push(
            `Data source '${sourceId}' must use a shared credential for Codeflow execution.`,
          );
        }
      }
    }

    // Light static check on inline Python strings if present.
    const pyCodeMatch = /nango\.python\(\s*\{[\s\S]*?code\s*:\s*`([\s\S]*?)`/g;
    let pm: RegExpExecArray | null;
    while ((pm = pyCodeMatch.exec(code)) !== null) {
      if (pm[1]) {
        const scan = scanPythonCode(pm[1]);
        if (!scan.ok) errors.push(`Python policy check failed: ${scan.reason ?? "blocked"}`);
      }
    }

    return { ok: errors.length === 0, errors, warnings, parsed };
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext) {
    if (toolName === "list_codeflows") {
      const items = await this.opts.codeflows.list();
      return toolOk({ items });
    }

    if (toolName === "get_codeflow") {
      const p = GetCodeflowSchema.safeParse(args);
      if (!p.success)
        return toolError("INVALID_ARGUMENT", p.error.issues[0]?.message ?? "Invalid args");
      const detail = await this.opts.codeflows.findBySlug(p.data.slug);
      if (!detail) return toolError("NOT_FOUND", `Codeflow '${p.data.slug}' not found.`);
      return toolOk(detail);
    }

    if (toolName === "create_codeflow") {
      const p = CreateCodeflowSchema.safeParse(args);
      if (!p.success)
        return toolError("INVALID_ARGUMENT", p.error.issues[0]?.message ?? "Invalid args");

      let code = p.data.code;
      let fromGroup: string | undefined;
      let fromSlug: string | undefined;
      let baseHash: string | undefined;
      let titleOverride = p.data.title;

      if (p.data.fromSlug) {
        const existing = await this.opts.codeflows.findBySlug(p.data.fromSlug);
        if (!existing) {
          return toolError("NOT_FOUND", `Published codeflow '${p.data.fromSlug}' not found.`);
        }
        code = code ?? existing.code;
        fromGroup = existing.group;
        fromSlug = existing.slug;
        baseHash = existing.contentHash;
        titleOverride = titleOverride ?? existing.title;
      }

      if (!code) {
        return toolError("INVALID_ARGUMENT", "Provide `{ title, code }` or `{ fromSlug }`.");
      }

      const check = await this.validateCode(code);
      if (!check.ok || !check.parsed) {
        return toolError("INVALID_ARGUMENT", check.errors.join("\n"));
      }

      const draftId = createId("cf");
      const inputs = resolveCodeflowInputs(check.parsed.meta);
      const payload: CodeflowBlockPayload = {
        draftId,
        title: titleOverride?.trim() || check.parsed.meta.title,
        code,
        meta: check.parsed.meta,
        inputs,
        status: "draft",
        ...(fromGroup ? { fromGroup } : {}),
        ...(fromSlug ? { fromSlug } : {}),
        ...(baseHash ? { baseHash } : {}),
      };
      this.emitDraftUpsert(ctx, draftId, 1, payload);

      return toolOk({
        draftId,
        title: payload.title,
        revision: 1,
        inputs,
        warnings: check.warnings,
      });
    }

    if (toolName === "patch_codeflow") {
      const p = PatchCodeflowSchema.safeParse(args);
      if (!p.success)
        return toolError("INVALID_ARGUMENT", p.error.issues[0]?.message ?? "Invalid args");

      const current = this.readDraft(ctx.sessionId, p.data.draftId);
      if (!current) {
        return toolError("NOT_FOUND", `Codeflow draft '${p.data.draftId}' not found in session.`);
      }
      const patched = applyHtmlEdits(current.payload.code, p.data.edits);
      if (!patched.ok) {
        return toolError("INVALID_ARGUMENT", patched.error);
      }
      const check = await this.validateCode(patched.html);
      if (!check.ok || !check.parsed) {
        return toolError("INVALID_ARGUMENT", check.errors.join("\n"));
      }

      const nextPayload: CodeflowBlockPayload = {
        ...current.payload,
        title: check.parsed.meta.title,
        code: patched.html,
        meta: check.parsed.meta,
        inputs: resolveCodeflowInputs(check.parsed.meta, current.payload.inputs),
        status: "draft",
        error: undefined,
      };
      const nextRev = current.revision + 1;
      this.emitDraftUpsert(ctx, p.data.draftId, nextRev, nextPayload);
      return toolOk({
        draftId: p.data.draftId,
        revision: nextRev,
        title: nextPayload.title,
        warnings: check.warnings,
      });
    }

    if (toolName === "validate_codeflow") {
      const p = ValidateCodeflowSchema.safeParse(args);
      if (!p.success)
        return toolError("INVALID_ARGUMENT", p.error.issues[0]?.message ?? "Invalid args");

      let code: string | null = null;
      if (p.data.draftId) {
        code = this.readDraft(ctx.sessionId, p.data.draftId)?.payload.code ?? null;
      } else if (p.data.slug) {
        code = (await this.opts.codeflows.findBySlug(p.data.slug))?.code ?? null;
      }
      if (!code) {
        return toolError("NOT_FOUND", "Provide a valid draftId or published slug to validate.");
      }
      const check = await this.validateCode(code);
      return toolOk({
        valid: check.ok,
        errors: check.errors,
        warnings: check.warnings,
        ...(check.parsed ? { meta: check.parsed.meta } : {}),
      });
    }

    if (toolName === "run_codeflow") {
      const p = RunCodeflowSchema.safeParse(args);
      if (!p.success)
        return toolError("INVALID_ARGUMENT", p.error.issues[0]?.message ?? "Invalid args");

      let draftId = p.data.draftId;
      let baseRevision = 0;
      let basePayload: CodeflowBlockPayload | null = null;

      if (draftId) {
        const current = this.readDraft(ctx.sessionId, draftId);
        if (!current) {
          return toolError("NOT_FOUND", `Codeflow draft '${draftId}' not found in session.`);
        }
        baseRevision = current.revision;
        basePayload = current.payload;
      } else if (p.data.slug) {
        const pub = await this.opts.codeflows.findBySlug(p.data.slug);
        if (!pub) return toolError("NOT_FOUND", `Published codeflow '${p.data.slug}' not found.`);
        draftId = createId("cf");
        basePayload = {
          draftId,
          title: pub.title,
          code: pub.code,
          meta: pub.meta,
          inputs: resolveCodeflowInputs(pub.meta),
          status: "draft",
          fromGroup: pub.group,
          fromSlug: pub.slug,
          baseHash: computeCodeHash(pub.code),
          publishedGroup: pub.group,
          publishedSlug: pub.slug,
          publishedVersion: pub.version,
        };
      } else {
        return toolError("INVALID_ARGUMENT", "Provide either `draftId` or `slug`.");
      }

      const parsed = await parseCodeflowSource(basePayload.code);
      const inputs = resolveCodeflowInputs(parsed.meta, p.data.inputs ?? basePayload.inputs);
      const userId = ctx.userId ?? DEFAULT_USER_ID;
      const runId = createId("cfrun");

      try {
        const execOut = await executeCodeflowScript(
          basePayload.code,
          inputs,
          {
            runId,
            userId,
            dataSources: this.opts.getDataSources(),
            resolveSharedCredential: this.opts.resolveSharedCredential,
            parquetCache: this.opts.parquetCache,
            blobs: this.opts.blobs,
            getSandboxAdapter: this.opts.getSandboxAdapter,
            callReadOnlyMcp: this.opts.callReadOnlyMcp,
          },
          { signal: ctx.signal },
        );

        const { blocks, summary } = await assembleCodeflowOutput({
          results: execOut.results,
          view: parsed.view,
          steps: execOut.steps,
          durationMs: execOut.durationMs,
          userId,
          parquetCache: this.opts.parquetCache,
        });

        const nextPayload: CodeflowBlockPayload = {
          ...basePayload,
          meta: parsed.meta,
          inputs,
          status: "completed",
          blocks,
          steps: execOut.steps,
          error: undefined,
          lastRunId: runId,
        };
        const nextRev = baseRevision + 1;
        this.emitDraftUpsert(ctx, draftId, nextRev, nextPayload);
        return toolOk({ draftId, revision: nextRev, runId, summary });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const failPayload: CodeflowBlockPayload = {
          ...basePayload,
          meta: parsed.meta,
          inputs,
          status: "failed",
          error: msg,
          lastRunId: runId,
        };
        const nextRev = baseRevision + 1;
        this.emitDraftUpsert(ctx, draftId, nextRev, failPayload);
        return toolError("INTERNAL", msg, {
          hint: "Inspect the error and patch the draft with patch_codeflow, then run_codeflow again.",
        });
      }
    }

    return toolError("NOT_FOUND", `Unknown codeflow tool '${toolName}'.`);
  }
}
