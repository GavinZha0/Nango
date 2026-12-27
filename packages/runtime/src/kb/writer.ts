// File-first writers & path-jailed readers for ~/Nango/space/kb/<id>/.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { NangoError } from "@nango/shared";
import { stringify as stringifyYaml } from "yaml";
import { parseMarkdownFrontmatter } from "../workspace/loader.js";

const SAFE_KB_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const MAX_PAGE_BYTES = 512 * 1024;
const MAX_ASSET_BYTES = 10 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

function assertSafeKbId(id: string): void {
  if (!SAFE_KB_ID.test(id)) {
    throw new NangoError("INVALID_STATE", `Invalid knowledge base id: '${id}'`);
  }
}

function writeAtomic(filePath: string, content: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  if (typeof content === "string") writeFileSync(tmp, content, "utf8");
  else writeFileSync(tmp, content);
  renameSync(tmp, filePath);
}

function resolveNearestRealPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
    cur = parent;
    if (existsSync(cur)) {
      return join(realpathSync(cur), ...tail);
    }
  }
}

// SECURITY: Confine every KB file operation strictly inside ~/Nango/space/kb/<kbId>/.
export function resolveKbPath(rootDir: string, kbId: string, relPath: string): string {
  assertSafeKbId(kbId);
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !cleanRel ||
    isAbsolute(relPath) ||
    cleanRel.includes("\0") ||
    cleanRel.split("/").some((s) => s === "" || s.startsWith("."))
  ) {
    throw new NangoError("POLICY_DENIED", `Invalid KB path: '${relPath}'`);
  }
  const kbDir = resolve(join(rootDir, "kb", kbId));
  const target = resolve(kbDir, cleanRel);
  if (target !== kbDir && !target.startsWith(`${kbDir}${sep}`)) {
    throw new NangoError("POLICY_DENIED", `KB path escapes directory: '${relPath}'`);
  }
  if (existsSync(kbDir)) {
    const realRoot = realpathSync(kbDir);
    const realTarget = resolveNearestRealPath(target);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
      throw new NangoError("POLICY_DENIED", `Symlink escapes KB directory: '${relPath}'`);
    }
  }
  return target;
}

export interface SaveKbIndexInput {
  name?: string;
  description?: string;
  version?: string;
  enabled?: boolean;
  body?: string;
}

export function saveKbIndex(rootDir: string, kbId: string, input: SaveKbIndexInput): string {
  assertSafeKbId(kbId);
  const kbDir = join(rootDir, "kb", kbId);
  const indexPath = join(kbDir, "INDEX.md");
  let existingMeta: Record<string, unknown> = {};
  let existingBody = "";
  if (existsSync(indexPath)) {
    const parsed = parseMarkdownFrontmatter(readFileSync(indexPath, "utf8"));
    existingMeta = parsed.meta;
    existingBody = parsed.body;
  }

  const name = (input.name ?? (existingMeta.name as string | undefined) ?? kbId).trim() || kbId;
  const description = (
    input.description ??
    (existingMeta.description as string | undefined) ??
    ""
  ).trim();
  const version =
    (input.version ?? (existingMeta.version as string | undefined) ?? "1.0.0").trim() || "1.0.0";
  const enabled =
    input.enabled ?? (typeof existingMeta.enabled === "boolean" ? existingMeta.enabled : true);
  const body = input.body !== undefined ? input.body : existingBody;

  const frontmatter: Record<string, unknown> = { name, version, enabled };
  if (description) frontmatter.description = description;
  const content = `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${body.trim()}\n`;
  writeAtomic(indexPath, content);
  return indexPath;
}

export function deleteKbDir(rootDir: string, kbId: string): void {
  assertSafeKbId(kbId);
  const dirPath = join(rootDir, "kb", kbId);
  if (!existsSync(dirPath)) return;
  rmSync(dirPath, { recursive: true, force: true });
}

export interface KbFileContent {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  mimeType: string;
  size: number;
}

export function readKbFile(
  rootDir: string,
  kbId: string,
  relPath: string,
  maxBytes = MAX_ASSET_BYTES,
): KbFileContent {
  const fullPath = resolveKbPath(rootDir, kbId, relPath);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    throw new NangoError("NOT_FOUND", `KB file not found: '${relPath}'`);
  }
  const buf = readFileSync(fullPath);
  if (buf.byteLength > maxBytes) {
    throw new NangoError(
      "INVALID_STATE",
      `KB file '${relPath}' exceeds limit (${buf.byteLength} > ${maxBytes} bytes)`,
    );
  }
  const normalizedPath = relative(resolve(join(rootDir, "kb", kbId)), fullPath).replace(/\\/g, "/");
  const ext = extname(fullPath).toLowerCase();
  const isBinary = ext in IMAGE_MIME || buf.subarray(0, Math.min(buf.length, 8192)).includes(0);
  const mimeType = IMAGE_MIME[ext] ?? (isBinary ? "application/octet-stream" : "text/markdown");
  return {
    path: normalizedPath,
    encoding: isBinary ? "base64" : "utf8",
    content: isBinary ? buf.toString("base64") : buf.toString("utf8"),
    mimeType,
    size: buf.byteLength,
  };
}

export function readKbFileRaw(
  rootDir: string,
  kbId: string,
  relPath: string,
): { buffer: Buffer; mimeType: string } {
  const fullPath = resolveKbPath(rootDir, kbId, relPath);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    throw new NangoError("NOT_FOUND", `KB file not found: '${relPath}'`);
  }
  const ext = extname(fullPath).toLowerCase();
  return {
    buffer: readFileSync(fullPath),
    mimeType: IMAGE_MIME[ext] ?? "application/octet-stream",
  };
}

export function writeKbTextFile(
  rootDir: string,
  kbId: string,
  relPath: string,
  content: string,
  opts?: { allowSourcesWrite?: boolean; allowIndexWrite?: boolean; description?: string },
): { path: string; size: number } {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!opts?.allowSourcesWrite && (cleanRel === "_sources" || cleanRel.startsWith("_sources/"))) {
    throw new NangoError("POLICY_DENIED", "Cannot overwrite immutable _sources/ files");
  }
  if (!opts?.allowIndexWrite && (cleanRel === "INDEX.md" || cleanRel === "README.md")) {
    throw new NangoError("POLICY_DENIED", "Cannot overwrite KB index metadata via write_kb_page");
  }
  if (content.includes("\0")) {
    throw new NangoError("INVALID_STATE", "KB text content must not contain NUL bytes");
  }
  let finalContent = content;
  if (opts?.description?.trim() && cleanRel.toLowerCase().endsWith(".md")) {
    const { meta, body } = parseMarkdownFrontmatter(content);
    const nextMeta = { ...meta, description: opts.description.trim() };
    finalContent = `---\n${stringifyYaml(nextMeta).trim()}\n---\n\n${body}\n`;
  }
  const bytes = Buffer.byteLength(finalContent, "utf8");
  if (bytes > MAX_PAGE_BYTES) {
    throw new NangoError(
      "INVALID_STATE",
      `KB page '${cleanRel}' exceeds ${MAX_PAGE_BYTES} bytes (${bytes} bytes)`,
    );
  }
  const fullPath = resolveKbPath(rootDir, kbId, cleanRel);
  writeAtomic(fullPath, finalContent);
  return { path: cleanRel, size: bytes };
}

export function writeKbAssetFile(
  rootDir: string,
  kbId: string,
  relPath: string,
  base64Content: string,
): { path: string; size: number } {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const targetRel = cleanRel.startsWith("assets/") ? cleanRel : `assets/${cleanRel}`;
  const buf = Buffer.from(base64Content, "base64");
  if (buf.byteLength > MAX_ASSET_BYTES) {
    throw new NangoError("INVALID_STATE", `Asset '${targetRel}' exceeds ${MAX_ASSET_BYTES} bytes`);
  }
  const fullPath = resolveKbPath(rootDir, kbId, targetRel);
  writeAtomic(fullPath, buf);
  return { path: targetRel, size: buf.byteLength };
}

export function renameKbPath(
  rootDir: string,
  kbId: string,
  fromPath: string,
  toPath: string,
): void {
  const fromClean = fromPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const toClean = toPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (fromClean === "INDEX.md" || toClean === "INDEX.md") {
    throw new NangoError("INVALID_STATE", "Cannot rename INDEX.md");
  }
  const src = resolveKbPath(rootDir, kbId, fromClean);
  const dst = resolveKbPath(rootDir, kbId, toClean);
  if (!existsSync(src)) throw new NangoError("NOT_FOUND", `KB path not found: '${fromPath}'`);
  if (existsSync(dst)) throw new NangoError("INVALID_STATE", `Target already exists: '${toPath}'`);
  mkdirSync(dirname(dst), { recursive: true });
  renameSync(src, dst);
}

export function deleteKbPath(rootDir: string, kbId: string, relPath: string): void {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel === "INDEX.md") {
    throw new NangoError(
      "INVALID_STATE",
      "Cannot delete INDEX.md; delete the knowledge base instead",
    );
  }
  const target = resolveKbPath(rootDir, kbId, cleanRel);
  if (!existsSync(target)) throw new NangoError("NOT_FOUND", `KB path not found: '${relPath}'`);
  rmSync(target, { recursive: true, force: true });
}
