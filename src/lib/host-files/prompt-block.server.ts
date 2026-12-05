/**
 * Prompt block informing built-in agents about authorized host-file workspaces.
 *
 * Emits nothing when `host.file.extra_roots` is empty so single-root
 * deployments keep zero extra prompt overhead.
 */

import "server-only";

import { getHostFileExtraRoots, getHostFileRoot } from "./jail.server";

export function buildHostFilesPromptBlock(): string {
  const extraRoots = getHostFileExtraRoots();
  if (extraRoots.length === 0) return "";

  const primaryRoot = getHostFileRoot();
  const lines: string[] = [
    "## Host File Workspaces",
    "You have access to multiple authorized host directories via host-file tools (`read_file`, `find_files`, `grep_files`, and write tools if enabled):",
  ];

  if (primaryRoot) {
    lines.push(
      `- **Primary workspace** (default for relative paths, read-write): \`${primaryRoot}\``,
    );
  }

  lines.push("- **Extra workspaces** (pass absolute paths inside these directories):");
  for (const root of extraRoots) {
    const modeTag = root.access === "rw" ? "read-write" : "read-only";
    const labelPart = root.label ? ` — ${root.label}` : "";
    lines.push(`  - \`${root.path}\` [${modeTag}]${labelPart}`);
  }

  lines.push(
    "Paths outside these authorized directories are rejected. Write calls targeting `[read-only]` workspaces are refused.",
  );

  return lines.join("\n");
}
