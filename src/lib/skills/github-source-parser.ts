/**
 * Parse user-supplied GitHub skill inputs into a structured source descriptor.
 *
 * Accepts:
 * - Full GitHub URLs: `https://github.com/owner/repo`,
 *   `https://github.com/owner/repo/tree/<ref>/<packDir>`
 * - Shorthands: `owner/repo`, `owner/repo/<packDir>`, `owner/repo@<skill-or-ref>`
 * - CLI commands: `npx skills add owner/repo --skill foo` (and `npx skill add`,
 *   `pnpx`/`bunx`, `-s`, `--yes`, `-g`, `-a ...`, etc.)
 *
 * Client-safe so forms can validate before posting. See docs/skills.md.
 */

import { parseGitHubSkillUrl } from "@/lib/skills/github-url";

export interface ParsedGitHubImportInput {
  owner: string;
  repo: string;
  /** Branch, tag, commit SHA, or `"HEAD"` for the repo's default branch. */
  ref: string;
  /** Explicit folder path inside the repo, or `""` when not pinned to a folder. */
  packDir: string;
  /** Explicit skill name from `--skill` / `-s`, if provided. */
  skillName?: string;
  /**
   * Ambiguous `@token` from `owner/repo@token` when no `--skill` flag was given:
   * in the `skills.sh` ecosystem this can be either a skill name or a git ref.
   */
  atToken?: string;
}

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/** Split a shell-like command string into tokens, respecting single/double quotes. */
function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isValidSegment(seg: string): boolean {
  return (
    seg.length > 0
    && seg !== "."
    && seg !== ".."
    && GITHUB_SEGMENT_RE.test(seg)
  );
}

/**
 * Parse a single source token (GitHub URL or `owner/repo[@token][/packDir]`).
 */
function parseSourceToken(
  token: string,
  explicitSkillName?: string,
): ParsedGitHubImportInput | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    const parsedUrl = parseGitHubSkillUrl(trimmed);
    if (!parsedUrl) return null;
    return {
      ...parsedUrl,
      ...(explicitSkillName ? { skillName: explicitSkillName } : {}),
    };
  }

  // Reject other schemes or git@ SSH URLs cleanly.
  if (trimmed.includes("://") || trimmed.startsWith("git@") || trimmed.includes("\\")) {
    return null;
  }

  const clean = trimmed.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/").filter((s) => s.length > 0);
  if (parts.length < 2) return null;

  const owner = parts[0];
  if (!isValidSegment(owner)) return null;

  let repoPart = parts[1];
  let atToken: string | undefined;
  const atIdx = repoPart.indexOf("@");
  if (atIdx !== -1) {
    atToken = repoPart.slice(atIdx + 1).trim();
    repoPart = repoPart.slice(0, atIdx);
    if (!atToken || atToken === "." || atToken === ".." || /\s/.test(atToken)) {
      return null;
    }
  }

  const repo = repoPart.endsWith(".git") ? repoPart.slice(0, -4) : repoPart;
  if (!isValidSegment(repo)) return null;

  const rest = parts.slice(2);
  if (rest.some((s) => s === "." || s === "..")) return null;
  const packDir = rest.join("/");

  // When `--skill` or an explicit `packDir` is already present, `@token` is a git ref.
  if (atToken && (explicitSkillName || packDir)) {
    return {
      owner,
      repo,
      ref: atToken,
      packDir,
      ...(explicitSkillName ? { skillName: explicitSkillName } : {}),
    };
  }

  return {
    owner,
    repo,
    ref: "HEAD",
    packDir,
    ...(explicitSkillName ? { skillName: explicitSkillName } : {}),
    ...(atToken ? { atToken } : {}),
  };
}

/**
 * Parse a GitHub skill URL, shorthand, or `npx skills add ...` command.
 * Returns `null` when the input cannot be interpreted as a public GitHub source.
 */
export function parseGitHubImportInput(raw: string): ParsedGitHubImportInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) return null;

  // Strip optional CLI prefix: `[npx|pnpx|bunx|yarn dlx] [-y|--yes] [skills|skill] add`
  let idx = 0;
  const first = tokens[0].toLowerCase();
  if (first === "npx" || first === "pnpx" || first === "bunx") {
    idx = 1;
    while (idx < tokens.length && (tokens[idx] === "-y" || tokens[idx] === "--yes")) {
      idx++;
    }
  } else if (first === "yarn" && tokens[1]?.toLowerCase() === "dlx") {
    idx = 2;
  }

  const cmd = tokens[idx]?.toLowerCase();
  if (cmd === "skills" || cmd === "skill" || cmd === "skills@latest") {
    idx++;
    if (tokens[idx]?.toLowerCase() === "add") {
      idx++;
    } else {
      return null;
    }
  }

  let sourceToken: string | null = null;
  let skillName: string | undefined;

  // Flags that take a following argument (ignored except `--skill` / `-s`).
  const VALUE_FLAGS = new Set(["-a", "--agent", "--rename"]);

  for (let i = idx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--skill" || tok === "-s") {
      const next = tokens[i + 1];
      if (!next || next.startsWith("-")) return null;
      skillName = next.trim();
      i++;
      continue;
    }
    if (tok.startsWith("--skill=")) {
      const val = tok.slice("--skill=".length).trim();
      if (!val) return null;
      skillName = val;
      continue;
    }
    if (VALUE_FLAGS.has(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    if (!sourceToken) {
      sourceToken = tok;
    }
  }

  if (!sourceToken) return null;
  return parseSourceToken(sourceToken, skillName);
}

/** Build a human-clickable GitHub URL for storing in `skill.source`. */
export function buildGitHubSkillSourceUrl(input: {
  owner: string;
  repo: string;
  ref: string;
  packDir: string;
}): string {
  const base = `https://github.com/${input.owner}/${input.repo}`;
  if (input.packDir) {
    return `${base}/tree/${input.ref}/${input.packDir}`;
  }
  if (input.ref && input.ref !== "HEAD") {
    return `${base}/tree/${input.ref}`;
  }
  return base;
}
