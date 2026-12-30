// Built-in workspace skills seeded into newly scaffolded ~/Nango/space/skills/ directories.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const KB_MAINTAINER_SKILL_ID = "kb-maintainer";

export const KB_MAINTAINER_SKILL_MD = `---
name: kb-maintainer
description: Maintain file-first Knowledge Bases following the LLM Wiki workflow — ingest raw sources into structured wiki pages, file verified query findings back as pages, and lint for stale or conflicting claims.
version: 1.0.0
---

# Knowledge Base Maintainer

Use this skill whenever the user asks to ingest documents into a Knowledge Base, organize or update wiki pages, file research findings back into a KB, or audit a KB for quality issues.

## Core Rules

1. **Treat \`_sources/\` as immutable evidence.** Never edit or overwrite files under \`_sources/\`. Summarize and synthesize them into normal Markdown wiki pages outside \`_sources/\`.
2. **Treat \`INDEX.md\` as human-owned.** Never overwrite \`INDEX.md\` directly; organize knowledge via folders and per-page YAML frontmatter \`description\` fields.
3. **Every wiki page needs a concise frontmatter \`description\`.** Start each Markdown page with:
   \`\`\`yaml
   ---
   description: One-sentence summary of what facts or decisions this page covers.
   ---
   \`\`\`
4. **Keep facts, not agent instructions, in KB pages.** KBs hold declarative knowledge (architecture, decisions, runbooks, references). Reusable procedures belong in a Skill.
5. **Always cite sources.** Reference raw files or existing pages using \`kbId/path:line\` so claims remain auditable.

## Workflows

### 1. Ingest (Raw Source → Wiki)
1. List pages with \`list_kb_pages\` and read the target file under \`_sources/\` with \`read_kb_page\`.
2. Search existing wiki pages with \`search_kb\` to find related topics before creating new files.
3. Create or update focused topic pages via \`write_kb_page\` with a clear \`description\`, structured headings, cross-links (\`[Topic](../folder/page.md)\`), and citations back to \`_sources/\`.
4. Avoid dumping raw transcripts verbatim; synthesize key facts, decisions, dates, and caveats.

### 2. Query & File Back
1. Answer the user's question using \`search_kb\` and \`read_kb_page\`, citing \`kbId/path:line\`.
2. When an answer synthesizes non-trivial findings across multiple pages or sources, offer to file it back as a reusable wiki page via \`write_kb_page\`.

### 3. Lint (Periodic Quality Check)
When asked to lint or audit a KB, inspect the tree and report:
- **Contradictions**: conflicting facts or versions across pages.
- **Stale claims**: outdated dates, deprecated endpoints, or superseded decisions.
- **Missing metadata**: pages lacking a frontmatter \`description\`.
- **Orphans & broken links**: pages with no inbound links or relative links pointing to missing files.
`;

export function seedBuiltinSkills(rootDir: string): void {
  const skillDir = join(rootDir, "skills", KB_MAINTAINER_SKILL_ID);
  const skillMd = join(skillDir, "SKILL.md");
  if (existsSync(skillMd)) return;
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(skillMd, KB_MAINTAINER_SKILL_MD, "utf8");
}
