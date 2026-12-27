// Progressive-disclosure KbToolProvider (list_kb_pages, read_kb_page, search_kb, write_kb_page).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NangoError,
  alphabeticCompare,
  type CapabilityGrant,
  type KbDefinition,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { extractFirstProseParagraph, parseMarkdownFrontmatter } from "../workspace/loader.js";
import { readKbFile, writeKbTextFile } from "./writer.js";

const READ_MAX_BYTES = 64 * 1024;
const MAX_SEARCH_HITS = 20;
const MAX_HITS_PER_PAGE = 3;

export interface KbProviderOptions {
  rootDir: string;
  getKbs: () => ReadonlyMap<string, KbDefinition>;
  getAgentKbs?: (agentId: string) => readonly string[] | undefined;
  onChanged?: () => void;
}

function flatten(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatAvailableKbsPrompt(kbs: readonly KbDefinition[]): string | undefined {
  const enabled = kbs.filter((k) => k.enabled);
  if (enabled.length === 0) return undefined;
  const sorted = [...enabled].sort((a, b) => alphabeticCompare(a.id, b.id));
  const lines: string[] = [
    "## Available Knowledge",
    "When a question matches a knowledge base below, call `list_kb_pages(kb_name)` or `search_kb(kb_name, query)`, then `read_kb_page(kb_name, page_path)`. Page bodies are never shown here.",
  ];
  for (const kb of sorted) {
    const desc = flatten(kb.description);
    lines.push(desc ? `- **${kb.id}**: ${desc}` : `- **${kb.id}**`);
    const topLevelCount = kb.pages.filter((p) => !p.includes("/")).length;
    if (topLevelCount > 0) {
      lines.push(`  - (${topLevelCount} top-level ${topLevelCount === 1 ? "page" : "pages"})`);
    }
    for (const f of kb.folders) {
      const depth = f.folder.split("/").length;
      const indent = "  ".repeat(depth);
      lines.push(
        `${indent}- ${flatten(f.folder)} (${f.pageCount} ${f.pageCount === 1 ? "page" : "pages"})`,
      );
    }
  }
  return lines.join("\n");
}

function windowByLine(
  raw: string,
  offset = 1,
  limit?: number,
): {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  nextOffset?: number;
} {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const totalLines = lines.length;
  const start = Math.max(1, Math.floor(offset));
  if (start > totalLines) {
    return { content: "", startLine: start, endLine: start - 1, totalLines, truncated: false };
  }
  const maxLines = limit ? Math.max(1, Math.min(5000, Math.floor(limit))) : totalLines;
  const out: string[] = [];
  let usedBytes = 0;
  let endLine = start - 1;
  let truncated = false;

  for (let i = start - 1; i < totalLines && out.length < maxLines; i++) {
    const line = lines[i]!;
    const sepBytes = out.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + sepBytes + lineBytes > READ_MAX_BYTES) {
      if (out.length === 0) {
        const buf = Buffer.from(line, "utf8").subarray(0, READ_MAX_BYTES);
        out.push(buf.toString("utf8").replace(/\uFFFD$/, ""));
        endLine = i + 1;
      }
      truncated = true;
      break;
    }
    out.push(line);
    usedBytes += sepBytes + lineBytes;
    endLine = i + 1;
  }

  if (!truncated && endLine < totalLines) truncated = true;
  return {
    content: out.join("\n"),
    startLine: start,
    endLine,
    totalLines,
    truncated,
    ...(truncated && endLine < totalLines ? { nextOffset: endLine + 1 } : {}),
  };
}

export class KbToolProvider implements ToolProvider {
  readonly namespace = "kb";
  private readonly opts: KbProviderOptions;
  private readonly agentBoundKbs = new Map<string, Set<string>>();

  constructor(opts: KbProviderOptions) {
    this.opts = opts;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const all = this.opts.getKbs();
    const bound = new Set<string>();
    for (const ref of caps.kbs ?? []) {
      const kb = all.get(ref) ?? [...all.values()].find((k) => k.name === ref);
      if (kb && kb.enabled) bound.add(kb.id);
    }
    this.agentBoundKbs.set(this.scopeKey(caps.agentId, caps.userId), bound);
    if (bound.size === 0) return [];

    return [
      {
        name: "list_kb_pages",
        description:
          "List pages in a bound knowledge base (with one-line descriptions), optionally scoped to a folder prefix.",
        inputSchema: {
          type: "object",
          properties: {
            kb_name: { type: "string", description: "Knowledge base id from Available Knowledge" },
            folder: { type: "string", description: "Optional folder prefix (e.g. architecture)" },
          },
          required: ["kb_name"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "read_kb_page",
        description:
          "Read a page from a bound knowledge base with optional 1-based line offset and limit (64 KB response cap).",
        inputSchema: {
          type: "object",
          properties: {
            kb_name: { type: "string", description: "Knowledge base id" },
            page_path: {
              type: "string",
              description: "Relative page path (e.g. architecture/auth-flow.md or INDEX.md)",
            },
            offset: { type: "number", description: "1-based start line (default 1)" },
            limit: { type: "number", description: "Max lines to read" },
          },
          required: ["kb_name", "page_path"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "search_kb",
        description:
          "Search text across all pages in a bound knowledge base and return matching paths with line snippets.",
        inputSchema: {
          type: "object",
          properties: {
            kb_name: { type: "string", description: "Knowledge base id" },
            query: { type: "string", description: "Keyword or phrase to search" },
          },
          required: ["kb_name", "query"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "list_kb_sources",
        description:
          "List immutable raw source files under _sources/ in a bound knowledge base (read-only).",
        inputSchema: {
          type: "object",
          properties: {
            kb_name: { type: "string", description: "Knowledge base id" },
          },
          required: ["kb_name"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "read_kb_source",
        description:
          "Read a text/Markdown raw source file under _sources/ in a bound knowledge base (64 KB line window).",
        inputSchema: {
          type: "object",
          properties: {
            kb_name: { type: "string", description: "Knowledge base id" },
            source_path: {
              type: "string",
              description: "Relative path under _sources/ (e.g. _sources/meeting-notes.md)",
            },
            offset: { type: "number", description: "1-based start line (default 1)" },
            limit: { type: "number", description: "Max lines to read" },
          },
          required: ["kb_name", "source_path"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "write_kb_page",
        description:
          "Create or update a Markdown/text page inside a bound knowledge base. Cannot modify _sources/ or delete pages.",
        inputSchema: {
          type: "object",
          properties: {
            kb_name: { type: "string", description: "Knowledge base id" },
            page_path: {
              type: "string",
              description: "Relative target path (e.g. runbooks/deploy.md)",
            },
            content: { type: "string", description: "Full UTF-8 page content" },
            description: {
              type: "string",
              description: "Optional one-line summary written into Markdown frontmatter",
            },
          },
          required: ["kb_name", "page_path", "content"],
        },
        isWrite: true,
        riskLevel: "high",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const kbRef = typeof input.kb_name === "string" ? input.kb_name.trim() : "";
    if (!kbRef) {
      throw new NangoError("INVALID_STATE", `${toolName} requires 'kb_name'`);
    }
    const kb = this.resolveBoundKb(kbRef, ctx);

    if (toolName === "list_kb_pages") {
      const folder =
        typeof input.folder === "string"
          ? input.folder
              .trim()
              .replace(/\\/g, "/")
              .replace(/^\/+|\/+$/g, "")
          : "";
      const matched = folder ? kb.pages.filter((p) => p.startsWith(`${folder}/`)) : [...kb.pages];
      if (folder && matched.length === 0) {
        return { ok: false, code: "FOLDER_NOT_FOUND", message: `Folder not found: ${folder}` };
      }
      const pages = matched.map((p) => {
        const full = join(kb.dirPath, p);
        let description = "";
        if (existsSync(full)) {
          try {
            const raw = readFileSync(full, "utf8");
            const { meta, body } = parseMarkdownFrontmatter(raw);
            description =
              typeof meta.description === "string" && meta.description.trim()
                ? meta.description.trim()
                : extractFirstProseParagraph(body, 180);
          } catch {
            // Ignore unreadable file metadata.
          }
        }
        return { path: p, ...(description ? { description } : {}) };
      });
      return {
        ok: true,
        kbName: kb.id,
        description: kb.description,
        ...(folder ? { folder } : {}),
        pages,
        ...(kb.assets.length > 0 ? { assets: kb.assets } : {}),
      };
    }

    if (toolName === "read_kb_page") {
      const pagePath = typeof input.page_path === "string" ? input.page_path.trim() : "";
      if (!pagePath) {
        throw new NangoError("INVALID_STATE", "read_kb_page requires 'page_path'");
      }
      let file;
      try {
        file = readKbFile(this.opts.rootDir, kb.id, pagePath);
      } catch {
        return { ok: false, code: "NO_SUCH_PAGE", message: `Page not found: ${pagePath}` };
      }
      if (file.encoding === "base64") {
        return {
          ok: false,
          code: "BINARY_ASSET",
          message: `'${pagePath}' is a binary asset (${file.mimeType}, ${file.size} bytes)`,
        };
      }
      const offset = typeof input.offset === "number" ? input.offset : 1;
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      const win = windowByLine(file.content, offset, limit);
      return {
        ok: true,
        kbName: kb.id,
        pagePath: file.path,
        ...win,
      };
    }

    if (toolName === "search_kb") {
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query) throw new NangoError("INVALID_STATE", "search_kb requires 'query'");
      const needle = query.toLowerCase();
      const hits: Array<{ path: string; line: number; snippet: string }> = [];
      const searchable = [kb.indexFile, ...kb.pages];
      for (const p of searchable) {
        if (hits.length >= MAX_SEARCH_HITS) break;
        const full = join(kb.dirPath, p);
        if (!existsSync(full)) continue;
        let pageHits = 0;
        try {
          const lines = readFileSync(full, "utf8").split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]!.toLowerCase().includes(needle)) {
              hits.push({ path: p, line: i + 1, snippet: lines[i]!.trim().slice(0, 220) });
              pageHits++;
              if (pageHits >= MAX_HITS_PER_PAGE || hits.length >= MAX_SEARCH_HITS) break;
            }
          }
          if (pageHits === 0 && p.toLowerCase().includes(needle) && hits.length < MAX_SEARCH_HITS) {
            hits.push({ path: p, line: 0, snippet: `[path match] ${p}` });
          }
        } catch {
          // Skip unreadable files.
        }
      }
      return { ok: true, kbName: kb.id, query, totalHits: hits.length, hits };
    }

    if (toolName === "list_kb_sources") {
      return { ok: true, kbName: kb.id, sources: kb.sources };
    }

    if (toolName === "read_kb_source") {
      const rawPath = typeof input.source_path === "string" ? input.source_path.trim() : "";
      if (!rawPath) throw new NangoError("INVALID_STATE", "read_kb_source requires 'source_path'");
      const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const targetPath = normalized.startsWith("_sources/") ? normalized : `_sources/${normalized}`;
      let file;
      try {
        file = readKbFile(this.opts.rootDir, kb.id, targetPath);
      } catch {
        return { ok: false, code: "NO_SUCH_PAGE", message: `Source not found: ${targetPath}` };
      }
      if (file.encoding === "base64") {
        return {
          ok: false,
          code: "BINARY_ASSET",
          message: `'${targetPath}' is binary (${file.mimeType}, ${file.size} bytes) and cannot be read as text`,
        };
      }
      const offset = typeof input.offset === "number" ? input.offset : 1;
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      return {
        ok: true,
        kbName: kb.id,
        sourcePath: file.path,
        ...windowByLine(file.content, offset, limit),
      };
    }

    if (toolName === "write_kb_page") {
      const pagePath = typeof input.page_path === "string" ? input.page_path.trim() : "";
      const content = typeof input.content === "string" ? input.content : "";
      const description = typeof input.description === "string" ? input.description : undefined;
      if (!pagePath || !content) {
        throw new NangoError("INVALID_STATE", "write_kb_page requires 'page_path' and 'content'");
      }
      const saved = writeKbTextFile(this.opts.rootDir, kb.id, pagePath, content, { description });
      this.opts.onChanged?.();
      return { ok: true, kbName: kb.id, pagePath: saved.path, size: saved.size };
    }

    throw new NangoError("NOT_FOUND", `Unknown kb tool: ${toolName}`);
  }

  private scopeKey(agentId: string, userId?: string): string {
    return `${agentId}::${userId ?? ""}`;
  }

  private resolveBoundKb(ref: string, ctx: ToolExecContext): KbDefinition {
    const all = this.opts.getKbs();
    let bound: Set<string> | undefined;
    if (this.opts.getAgentKbs) {
      bound = new Set<string>();
      for (const kbRef of this.opts.getAgentKbs(ctx.agentId) ?? []) {
        const match = all.get(kbRef) ?? [...all.values()].find((k) => k.name === kbRef);
        if (match && match.enabled) bound.add(match.id);
      }
    } else {
      bound =
        this.agentBoundKbs.get(this.scopeKey(ctx.agentId, ctx.userId)) ??
        this.agentBoundKbs.get(this.scopeKey(ctx.agentId));
    }
    const kb = all.get(ref) ?? [...all.values()].find((k) => k.name === ref);
    if (!kb || !kb.enabled || !bound?.has(kb.id)) {
      // SECURITY: Clean failure envelope — never leak unbound or disabled KB names.
      throw new NangoError("NOT_FOUND", `KB_NOT_AVAILABLE: Knowledge base "${ref}" is unavailable`);
    }
    return kb;
  }
}
