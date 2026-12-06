/**
 * Built-in tool catalog + dispatch-side builder.
 *
 * @see ./catalog.ts
 */

import "server-only";

import type { ToolDefinition } from "@/lib/copilot/index.server";

import {
  buildCreateFolderTool,
  buildDeleteFileTool,
  buildEditFileTool,
  buildFindFilesTool,
  buildGrepFilesTool,
  buildMoveFileTool,
  buildReadFileTool,
} from "@/lib/host-files/runtime-tools";
import {
  buildReadLocalCommandOutputTool,
  buildStopLocalCommandTool,
} from "@/lib/local-shell/runtime-tools";

import { BUILTIN_TOOLS, findBuiltinTool } from "./catalog";

export {
  BUILTIN_TOOLS,
  findBuiltinTool,
  isKnownBuiltinTool,
  listBuiltinToolDescriptors,
  listWorkflowToolDescriptors,
  type BuiltinToolEntry,
  type BuiltinToolCategory,
  type BuiltinToolDescriptor,
} from "./catalog";

/**
 * Toggles that grant write reach into the host folder. `create_folder`
 * exists because `write_file` and `download_file` both require the parent
 * directory to pre-exist and had no way to make one.
 */
const HOST_WRITE_TOOLS = new Set(["write_file", "download_file"]);

/**
 * Text file toggles (`read_file`, `write_file`). Enabling either one
 * automatically mounts `find_files` and `grep_files` for discovery.
 */
const HOST_TEXT_FILE_TOOLS = new Set(["read_file", "write_file"]);

/**
 * CONTRACT: these ride along with a capability instead of being ticked,
 * so they are deliberately absent from `BUILTIN_TOOLS` — they never show
 * up in the editor checkbox list (`/api/builtin-tools`) and cannot be
 * switched off independently. An agent that can write files can always
 * create a directory inside the same mount and edit a file it could
 * already overwrite; nothing wider is granted.
 */
const AUXILIARY_TOOLS: Record<string, () => ToolDefinition> = {
  create_folder: buildCreateFolderTool,
  edit_file: buildEditFileTool,
  move_file: buildMoveFileTool,
  delete_file: buildDeleteFileTool,
  find_files: buildFindFilesTool,
  grep_files: buildGrepFilesTool,
  read_local_command_output: buildReadLocalCommandOutputTool,
  stop_local_command: buildStopLocalCommandTool,
};

function auxiliaryTools(names: readonly string[]): string[] {
  const out: string[] = [];
  if (names.some((name) => HOST_WRITE_TOOLS.has(name))) out.push("create_folder");
  // `edit_file`, `move_file`, and `delete_file` follow write_file only:
  // download_file brings bytes in, it does not grant file management/editing.
  if (names.includes("write_file")) {
    out.push("edit_file", "move_file", "delete_file");
  }
  if (names.some((name) => HOST_TEXT_FILE_TOOLS.has(name))) {
    out.push("find_files", "grep_files");
  }
  if (names.includes("run_local_command")) {
    out.push("read_local_command_output", "stop_local_command");
  }
  return out;
}

/**
 * Resolve a list of bound built-in-tool slugs into actual
 * `ToolDefinition`s. Unknown slugs are dropped silently (a junction
 * row pointing at a retired tool name should not crash the run).
 */
export interface BuildBuiltinToolsOptions {
  /** Ephemeral read-only single-file paths granted for the current chat turn. */
  sessionReadOnlyFiles?: readonly string[];
}

export function buildBuiltinTools(
  names: readonly string[],
  opts?: BuildBuiltinToolsOptions,
): ToolDefinition[] {
  if (names.length === 0) return [];
  const hostFileOpts = opts?.sessionReadOnlyFiles?.length
    ? { sessionFiles: opts.sessionReadOnlyFiles }
    : undefined;
  const seen = new Set<string>();
  const out: ToolDefinition[] = [];
  for (const name of [...names, ...auxiliaryTools(names)]) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name === "read_file" && hostFileOpts) {
      out.push(buildReadFileTool(hostFileOpts));
      continue;
    }
    if (name === "grep_files" && hostFileOpts) {
      out.push(buildGrepFilesTool(hostFileOpts));
      continue;
    }
    const auxiliary = AUXILIARY_TOOLS[name];
    if (auxiliary) {
      out.push(auxiliary());
      continue;
    }
    const entry = findBuiltinTool(name);
    if (!entry) continue;
    const built = entry.build();
    if (Array.isArray(built)) {
      out.push(...built);
    } else {
      out.push(built);
    }
  }
  return out;
}

/** Force-import for side-effect modules that should not be tree-shaken. */
void BUILTIN_TOOLS;
