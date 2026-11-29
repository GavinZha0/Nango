/**
 * Parse public GitHub skill folder URLs into `{ owner, repo, ref, packDir }`.
 *
 * Client-safe (no `server-only` import) so both catalog validation and server
 * fetchers share the same URL contract. See docs/skills.md.
 */

export interface ParsedGitHubSkillRef {
  owner: string;
  repo: string;
  /** Branch, tag, commit SHA, or `"HEAD"` for the repository default branch. */
  ref: string;
  /** Relative POSIX path to the skill directory inside the repo (`""` = repo root). */
  packDir: string;
}

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Parse a public GitHub URL pointing to a skill directory or repository root:
 * - `https://github.com/<owner>/<repo>/tree/<ref>/<packDir...>`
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
  if (
    !owner
    || !rawRepo
    || owner === "."
    || owner === ".."
    || rawRepo === "."
    || rawRepo === ".."
    || !GITHUB_SEGMENT_RE.test(owner)
    || !GITHUB_SEGMENT_RE.test(rawRepo)
  ) {
    return null;
  }

  if (parts.length === 2) {
    return { owner, repo: rawRepo, ref: "HEAD", packDir: "" };
  }

  if (parts[2] !== "tree" || parts.length < 4) {
    return null;
  }

  const ref = parts[3];
  if (!ref || ref === "." || ref === ".." || /\s/.test(ref)) {
    return null;
  }

  const packSegments = parts.slice(4);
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
