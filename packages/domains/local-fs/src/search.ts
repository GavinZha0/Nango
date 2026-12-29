// Symlink-safe directory traversal, glob matching, regex grep, and numbered snippets for local-fs.
import { openSync, readSync, readdirSync, statSync, closeSync } from "node:fs";
import { join, relative } from "node:path";
import { NangoError } from "@nango/shared";

const DEFAULT_IGNORED_DIRS = new Set(["node_modules", ".git"]);
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 300;
const BINARY_PROBE_BYTES = 4096;

export interface DirEntryInfo {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  mtime: string;
}

export interface FoundFileInfo {
  path: string;
  size: number;
  mtime: string;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export function formatNumberedLines(lines: readonly string[], startLine: number): string {
  if (lines.length === 0) return "";
  const endLine = startLine + lines.length - 1;
  const width = Math.max(4, String(endLine).length);
  return lines
    .map((line, i) => `${String(startLine + i).padStart(width, " ")}\t${line}`)
    .join("\n");
}

export function buildEditSnippet(
  content: string,
  matchIndex: number,
  replacementLen: number,
): string {
  const before = content.slice(0, matchIndex);
  const startLineIdx = before.split(/\r?\n/).length - 1;
  const replacedLines = content
    .slice(matchIndex, matchIndex + replacementLen)
    .split(/\r?\n/).length;
  const allLines = content.split(/\r?\n/);
  const from = Math.max(0, startLineIdx - 2);
  const to = Math.min(allLines.length, startLineIdx + replacedLines + 2);
  return formatNumberedLines(allLines.slice(from, to), from + 1);
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized) {
    throw new NangoError("INVALID_STATE", "Glob pattern must be non-empty.");
  }
  const hasSlash = normalized.includes("/");
  const source = hasSlash ? normalized : `**/${normalized}`;
  let out = "^";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "*") {
      if (source[i + 1] === "*") {
        if (source[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = source.indexOf("}", i + 1);
      if (close !== -1) {
        const alts = source
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.replace(/[.+^$|()[\]\\]/g, "\\$&"));
        out += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

function toPosixRel(root: string, target: string): string {
  return relative(root, target).replace(/\\/g, "/");
}

function isLikelyBinary(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    const bytesRead = readSync(fd, buf, 0, BINARY_PROBE_BYTES, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function listDirectoryRecursive(opts: {
  root: string;
  depth: number;
  limit: number;
  isAllowed: (absPath: string) => boolean;
}): { entries: DirEntryInfo[]; truncated: boolean } {
  const entries: DirEntryInfo[] = [];
  let truncated = false;

  const walk = (dir: string, currentDepth: number): void => {
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (entries.length >= opts.limit) {
        truncated = true;
        return;
      }
      if (d.isDirectory() && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
      const fullPath = join(dir, d.name);
      if (!opts.isAllowed(fullPath)) continue;

      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      const isDir = stat.isDirectory();
      entries.push({
        name: d.name,
        path: toPosixRel(opts.root, fullPath),
        type: isDir ? "dir" : "file",
        size: isDir ? 0 : stat.size,
        mtime: stat.mtime.toISOString(),
      });
      if (isDir && currentDepth < opts.depth) {
        walk(fullPath, currentDepth + 1);
      }
    }
  };

  walk(opts.root, 1);
  return { entries, truncated };
}

export function findFilesByGlob(opts: {
  root: string;
  pattern: string;
  limit: number;
  isAllowed: (absPath: string) => boolean;
}): { files: FoundFileInfo[]; total: number; truncated: boolean } {
  const re = globToRegExp(opts.pattern);
  const allowIgnored = opts.pattern.includes("node_modules") || opts.pattern.includes(".git");
  const allMatches: FoundFileInfo[] = [];

  const walk = (dir: string): void => {
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isDirectory() && !allowIgnored && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
      const fullPath = join(dir, d.name);
      if (!opts.isAllowed(fullPath)) continue;

      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        const rel = toPosixRel(opts.root, fullPath);
        if (re.test(rel)) {
          allMatches.push({
            path: rel,
            size: stat.size,
            mtime: stat.mtime.toISOString(),
          });
        }
      }
    }
  };

  walk(opts.root);
  allMatches.sort((a, b) => a.path.localeCompare(b.path));
  const truncated = allMatches.length > opts.limit;
  return {
    files: truncated ? allMatches.slice(0, opts.limit) : allMatches,
    total: allMatches.length,
    truncated,
  };
}

export function grepFilesContent(opts: {
  root: string;
  pattern: string;
  glob?: string;
  ignoreCase?: boolean;
  limit: number;
  isAllowed: (absPath: string) => boolean;
  readText: (absPath: string) => string;
}): { matches: GrepMatch[]; total: number; truncated: boolean } {
  let re: RegExp;
  try {
    re = new RegExp(opts.pattern, opts.ignoreCase ? "i" : "");
  } catch (err) {
    throw new NangoError(
      "INVALID_STATE",
      `Invalid regex pattern '${opts.pattern}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const globRe = opts.glob?.trim() ? globToRegExp(opts.glob) : null;
  const matches: GrepMatch[] = [];
  let total = 0;

  const walk = (dir: string): void => {
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.isDirectory() && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
      const fullPath = join(dir, d.name);
      if (!opts.isAllowed(fullPath)) continue;

      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        if (stat.size > MAX_GREP_FILE_BYTES) continue;
        const rel = toPosixRel(opts.root, fullPath);
        if (globRe && !globRe.test(rel)) continue;
        if (isLikelyBinary(fullPath)) continue;
        let text: string;
        try {
          text = opts.readText(fullPath);
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (re.test(line)) {
            total++;
            if (matches.length < opts.limit) {
              matches.push({
                path: rel,
                line: i + 1,
                text:
                  line.length > MAX_GREP_LINE_CHARS
                    ? `${line.slice(0, MAX_GREP_LINE_CHARS)}…`
                    : line,
              });
            }
          }
        }
      }
    }
  };

  walk(opts.root);
  return { matches, total, truncated: total > matches.length };
}
