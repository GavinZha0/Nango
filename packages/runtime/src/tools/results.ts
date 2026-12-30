// Production-time tool output bounding (BlobStore externalization) & owner-checked read_tool_output.
import type { BlobStore, KernelStore } from "@nango/kernel";
import {
  DEFAULT_USER_ID,
  NangoError,
  type BlobRef,
  type CapabilityGrant,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 16_000;
export const MAX_TOOL_IMAGE_BYTES = 5 * 1024 * 1024;
const PREVIEW_HEAD_CHARS = 4_000;
const PREVIEW_TAIL_CHARS = 2_000;
const DEFAULT_READ_LIMIT = 8_000;
const MAX_READ_LIMIT = 16_000;
const BLOB_PATH_RE = /^\d{4}-\d{2}\/[a-f0-9]{64}$/;

export interface BoundedToolOutput {
  truncated: true;
  totalChars: number;
  blobRef: string;
  preview: {
    head: string;
    tail: string;
  };
  hint: string;
}

type MediaPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image-data"; readonly data: string; readonly mediaType: string };

function isMediaContentWrapper(
  val: unknown,
): val is { readonly nangoMediaContent: readonly MediaPart[] } {
  return (
    Boolean(val) &&
    typeof val === "object" &&
    Array.isArray((val as { nangoMediaContent?: unknown }).nangoMediaContent)
  );
}

function estimateBase64Bytes(b64: string): number {
  const trimmed = b64.trim();
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function boundToolOutput(
  output: unknown,
  blobs: BlobStore | undefined,
  maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  maxImageBytes = MAX_TOOL_IMAGE_BYTES,
): { output: unknown; blobRef?: BlobRef } {
  if (!blobs || output === null || output === undefined) {
    return { output };
  }

  // Preserve image-data parts so screenshots/charts are not destroyed by text serialization.
  if (isMediaContentWrapper(output)) {
    let changed = false;
    let lastBlobRef: BlobRef | undefined;
    const nextParts: MediaPart[] = [];

    for (const part of output.nangoMediaContent) {
      if (part.type === "text") {
        if (part.text.length > maxChars) {
          const { blobRef } = blobs.maybeExternalize(part.text, "text/plain");
          if (blobRef) {
            changed = true;
            lastBlobRef = blobRef;
            nextParts.push({
              type: "text",
              text: [
                part.text.slice(0, PREVIEW_HEAD_CHARS),
                `\n... [truncated ${part.text.length} chars; use read_tool_output(ref="${blobRef.path}", offset, limit) to read more] ...\n`,
                part.text.slice(-PREVIEW_TAIL_CHARS),
              ].join(""),
            });
            continue;
          }
        }
        nextParts.push(part);
      } else if (part.type === "image-data") {
        if (estimateBase64Bytes(part.data) > maxImageBytes) {
          const bytes = Buffer.from(part.data, "base64");
          if (bytes.byteLength > maxImageBytes) {
            const { blobRef } = blobs.maybeExternalize(bytes, part.mediaType);
            changed = true;
            if (blobRef) lastBlobRef = blobRef;
            const sizeMb = (bytes.byteLength / (1024 * 1024)).toFixed(2);
            const limitMb = (maxImageBytes / (1024 * 1024)).toFixed(2);
            nextParts.push({
              type: "text",
              text: blobRef
                ? `[Image omitted: ${part.mediaType} (${sizeMb} MB) exceeded the ${limitMb} MB inline limit. Saved to blobRef="${blobRef.path}".]`
                : `[Image omitted: ${part.mediaType} (${sizeMb} MB) exceeded the ${limitMb} MB inline limit.]`,
            });
            continue;
          }
        }
        nextParts.push(part);
      }
    }

    if (!changed) return { output };
    return {
      output: { nangoMediaContent: nextParts },
      ...(lastBlobRef ? { blobRef: lastBlobRef } : {}),
    };
  }

  const serialized = typeof output === "string" ? output : JSON.stringify(output);
  if (!serialized || serialized.length <= maxChars) {
    return { output };
  }
  const { blobRef } = blobs.maybeExternalize(serialized, "text/plain");
  if (!blobRef) {
    return { output };
  }
  const bounded: BoundedToolOutput = {
    truncated: true,
    totalChars: serialized.length,
    blobRef: blobRef.path,
    preview: {
      head: serialized.slice(0, PREVIEW_HEAD_CHARS),
      tail: serialized.slice(-PREVIEW_TAIL_CHARS),
    },
    hint: `Output exceeded ${maxChars} chars (${serialized.length} total). Use read_tool_output(ref="${blobRef.path}", offset, limit) to read more.`,
  };
  return { output: bounded, blobRef };
}

export interface OutputReaderProviderOptions {
  store: KernelStore;
  blobs: BlobStore;
}

// Built-in read-only tool for paged inspection of externalized tool outputs, strictly scoped by userId.
export class OutputReaderToolProvider implements ToolProvider {
  readonly namespace = "output";
  private readonly opts: OutputReaderProviderOptions;

  constructor(opts: OutputReaderProviderOptions) {
    this.opts = opts;
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    return [
      {
        name: "read_tool_output",
        description:
          "Read a slice of a truncated tool output previously externalized to BlobStore by its blobRef.",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            ref: {
              type: "string",
              description: "Exact blobRef string returned in the truncated tool result",
            },
            offset: {
              type: "number",
              description: "0-based character offset (default 0)",
            },
            limit: {
              type: "number",
              description: `Max characters to return (default ${DEFAULT_READ_LIMIT}, max ${MAX_READ_LIMIT})`,
            },
          },
          required: ["ref"],
        },
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    if (toolName !== "read_tool_output") {
      throw new NangoError("NOT_FOUND", `Unknown output tool: ${toolName}`);
    }
    const input = (args && typeof args === "object" ? args : {}) as {
      ref?: unknown;
      offset?: unknown;
      limit?: unknown;
    };
    const ref = typeof input.ref === "string" ? input.ref.trim() : "";
    // SECURITY: Reject arbitrary host paths or traversal; only canonical BlobStore refs are accepted.
    if (!BLOB_PATH_RE.test(ref)) {
      throw new NangoError("POLICY_DENIED", `Invalid tool output reference: '${ref}'`);
    }
    const userId = ctx.userId ?? DEFAULT_USER_ID;
    // SECURITY: Verify this blobRef belongs to a tool.result owned by the requesting userId.
    if (!this.opts.store.history.hasUserBlobRef(userId, ref)) {
      throw new NangoError(
        "POLICY_DENIED",
        `Tool output reference '${ref}' is not accessible to this user`,
      );
    }

    const full = this.opts.blobs.readText({
      blobId: "",
      path: ref,
      sha256: "",
      sizeBytes: 0,
      preview: "",
      contentType: "text/plain",
    });
    const offset = Math.max(0, Math.floor(Number(input.offset ?? 0) || 0));
    const limit = Math.max(
      1,
      Math.min(
        MAX_READ_LIMIT,
        Math.floor(Number(input.limit ?? DEFAULT_READ_LIMIT) || DEFAULT_READ_LIMIT),
      ),
    );
    const content = full.slice(offset, offset + limit);
    return {
      ref,
      offset,
      limit,
      totalChars: full.length,
      hasMore: offset + content.length < full.length,
      content,
    };
  }
}
