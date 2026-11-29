/**
 * Parse and format public GitHub skill references.
 *
 * Accepts:
 * - Full GitHub URLs: `https://github.com/owner/repo`,
 *   `https://github.com/owner/repo/tree/<ref>/<packDir>`
 * - Shorthands: `owner/repo`, `owner/repo/<packDir>`, `owner/repo@<skill-or-ref>`
 * - CLI commands: `npx skills add owner/repo --skill foo` (and `npx skill add`,
 *   `pnpx`/`bunx`/`yarn dlx`, `-s`, `--yes`, `-g`, `-a ...`, etc.)
 *
 * Client-safe (no `server-only` import) so catalog validation, forms, and server
 * fetchers share the same contract. See docs/skills.md.
 */

export interface ParsedGitHubSkillRef {
  owner: string;
  repo: string;
  /** Branch, tag, commit SHA, or `"HEAD"` for the repository default branch. */
  ref: string;
  /** Relative POSIX path to the skill directory inside the repo (`""` = repo root). */
  packDir: string;
}

export interface ParsedGitHubImportInput extends ParsedGitHubSkillRef {
  /** Explicit skill name from `--skill` / `-s`, if provided. */
  skillName?: string;
  /**
   * Ambiguous `@token` from `owner/repo@token` when no `--skill` flag was given:
   * in the `skills.sh` ecosystem this can be either a skill name or a git ref.
   */
  atToken?: string;
}

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

function isValidSegment(seg: string): boolean {
  return (
    seg.length > 0
    && seg !== "."
    && seg !== ".."
    && GITHUB_SEGMENT_RE.test(seg)
  );
}

/**
 * Parse a public GitHub URL pointing to a skill directory, a `SKILL.md` blob,
 * or a repository root:
 * - `https://github.com/<owner>/<repo>/tree/<ref>/<packDir...>`
 * - `https://github.com/<owner>/<repo>/blob/<ref>/<packDir...>/SKILL.md`
 * - `https://github.com/<owner>/<repo>/tree/<ref>`
 * - `https://github.com/<owner>/<repo>`
 *
 * Returns `null` when the URL is not a valid GitHub skill URL.
 */
export function parseGitHubSkillUrl(rawUrl: string): ParsedGitHubSkillRef | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // SECURITY: check raw path segments before `new URL()` collapses `..` / `.`.
  const rawPathMatch = trimmed.match(/^https:\/\/[^/?#]+(\/[^?#]*)?/i);
  if (rawPathMatch?.[1]) {
    const rawSegs = rawPathMatch[1].split("/");
    for (const seg of rawSegs) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return null;
      }
      if (decoded === "." || decoded === ".." || decoded.includes("\\")) {
        return null;
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;

  const segments = parsed.pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return null;
      }
    });

  if (segments.some((s) => s === null)) return null;
  const parts = segments as string[];
  if (parts.length < 2) return null;

  const owner = parts[0];
  const rawRepo = parts[1].endsWith(".git") ? parts[1].slice(0, -4) : parts[1];
  if (!isValidSegment(owner) || !isValidSegment(rawRepo)) {
    return null;
  }

  if (parts.length === 2) {
    return { owner, repo: rawRepo, ref: "HEAD", packDir: "" };
  }

  if ((parts[2] !== "tree" && parts[2] !== "blob") || parts.length < 4) {
    return null;
  }

  const ref = parts[3];
  if (!ref || ref === "." || ref === ".." || /\s/.test(ref)) {
    return null;
  }

  let packSegments = parts.slice(4);
  if (parts[2] === "blob") {
    const leaf = packSegments[packSegments.length - 1];
    if (!leaf || leaf.toLowerCase() !== "skill.md") {
      return null;
    }
    packSegments = packSegments.slice(0, -1);
  }

  if (packSegments.some((s) => s === "." || s === ".." || s.includes("\\"))) {
    return null;
  }

  return {
    owner,
    repo: rawRepo,
    ref,
    packDir: packSegments.join("/"),
  };
}

/** Build the codeload tarball download URL for a parsed GitHub reference. */
export function buildGitHubTarballUrl(ref: ParsedGitHubSkillRef): string {
  return (
    `https://codeload.github.com/`
    + `${encodeURIComponent(ref.owner)}/`
    + `${encodeURIComponent(ref.repo)}/tar.gz/`
    + `${encodeURIComponent(ref.ref)}`
  );
}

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

/** Parse a single source token (GitHub URL or `owner/repo[@token][/packDir]`). */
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
export function buildGitHubSkillSourceUrl(input: ParsedGitHubSkillRef): string {
  const base = `https://github.com/${input.owner}/${input.repo}`;
  if (input.packDir) {
    return `${base}/tree/${input.ref}/${input.packDir}`;
  }
  if (input.ref && input.ref !== "HEAD") {
    return `${base}/tree/${input.ref}`;
  }
  return base;
}
