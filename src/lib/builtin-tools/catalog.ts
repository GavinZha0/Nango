/**
 * Catalog of user-selectable built-in tools.
 *
 * SCOPE: entries here are global capability toggles — zero-arg
 * factories (`() => ToolDefinition`) that produce a tool meaningful
 * on its own, without any per-agent binding to enumerate against.
 * Admins surface them through `BuiltinAgentEditor`'s "Built-in Tools"
 * checkbox section.
 *
 * Tools that depend on a binding (data source / SSH host / skill /
 * supervisor flag) do NOT live here — they are constructed alongside
 * their binding in the corresponding domain module and auto-mounted
 * by `runner/dispatch/builtin.ts`.
 */

import "server-only";

import type { ToolDefinition } from "@/lib/copilot/index.server";

import { buildRunInSandboxTool } from "@/lib/sandbox/runtime-tools";
import { buildWebSearchTool } from "@/lib/web-search/runtime-tools";
import { buildDownloadFileTool } from "@/lib/host-files/download-runtime-tools";
import { buildReadFileTool, buildWriteFileTool } from "@/lib/host-files/runtime-tools";
import { buildRunLocalCommandTool } from "@/lib/local-shell/runtime-tools";
import {
  buildGenerateEchartsConfigTool,
  buildGenerateHtmlPageTool,
  buildGenerateBentoSlidesTool,
  buildEditBentoSlidesTool,
} from "@/lib/outcomes/runtime-tools";
import { buildRepeatTool } from "@/lib/repeater/runtime-tools";

/** Coarse grouping for the UI's section headings. */
export type BuiltinToolCategory = "sandbox" | "search" | "outcomes" | "files";

export interface BuiltinToolEntry {
  /** Tool name as registered with `defineTool`; ALSO the slug stored in
   *  `builtin_agent_tool.builtin_tool`. Single source of truth. */
  readonly name: string;
  readonly displayName: string;
  /** Short description for the editor checkbox label. The full
   *  `description` shown to the LLM lives on the `defineTool` call. */
  readonly description: string;
  readonly category: BuiltinToolCategory;
  readonly input_schema?: Record<string, unknown>;
  /** Companion tools bundled under this capability toggle (e.g. edit_bento_slides with generate_bento_slides). */
  readonly bundled?: readonly BuiltinToolDescriptor[];
  /** Factory called once per agent run when this tool is bound. May return multiple tools. */
  readonly build: () => ToolDefinition | ToolDefinition[];
}

export const BUILTIN_TOOLS: readonly BuiltinToolEntry[] = [
  {
    name: "generate_echarts_config",
    displayName: "Generate Echarts config",
    description:
      "Generate a chart configuration based on ECharts for data visualization.",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        option: {
          type: "string",
          description: "ECharts option configuration object or JSON string.",
        },
        title: {
          type: "string",
          description: "Optional chart title.",
        },
      },
      required: ["option"],
    },
    build: buildGenerateEchartsConfigTool,
  },
  {
    name: "run_code_in_sandbox",
    displayName: "Run code in sandbox",
    description:
      "Execute Python/JavaScript in an isolated sandbox with read-only datasets at ./tmp/data/<name>/.",
    category: "sandbox",
    input_schema: {
      type: "object",
      properties: {
        language: {
          type: "string",
          enum: ["python", "javascript"],
          default: "python",
          description: "Interpreter to run code in ('python' or 'javascript').",
        },
        code_text: {
          type: "string",
          description: "Source code body to execute in the sandbox.",
        },
        datasets: {
          type: "array",
          items: { type: "string" },
          description: "Optional dataset handles exposed at ./tmp/data/<name>/.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 300,
          default: 30,
          description: "Execution timeout in seconds.",
        },
      },
      required: ["language", "code_text"],
    },
    build: buildRunInSandboxTool,
  },
  {
    name: "read_file",
    displayName: "Read host file",
    // CONTRACT: mounted separately from write_file on purpose — that split
    // is how an admin gives an agent read-only vs read-write reach.
    description:
      "Read a UTF-8 text file or list a directory inside the mounted shared folder (`host.file.root`; root-relative paths only).",
    category: "files",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Root-relative file or directory path, e.g. \"notes/todo.md\". " +
            "A directory returns a listing instead of content.",
        },
        offset: {
          type: "integer",
          minimum: 1,
          description:
            "1-based first line to return, or the first entry of a " +
            "directory listing. In a raw file read it is a 1-based BYTE " +
            "position instead. Default 1.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description:
            "Max lines to return (1-2000). Default 500. For a directory " +
            "this is the number of entries, capped at 500. A raw file read " +
            "ignores it — there the byte budget is the only bound.",
        },
        raw: {
          type: "boolean",
          description:
            "Return the content exactly as stored — no line splitting, no " +
            "line-ending normalization. Applies to files: offset counts " +
            "bytes, limit is ignored, and the byte budget still caps each " +
            "call. Page on with the returned nextByteOffset to reach " +
            "content a line window cut off. Default false.",
        },
      },
      required: ["path"],
    },
    build: buildReadFileTool,
  },
  {
    name: "write_file",
    displayName: "Write host file",
    // Mounting this also brings `edit_file` (substring edits) and
    // `create_folder`, none of which are tickable on their own.
    description:
      "Create, replace, or append a UTF-8 text file inside the mounted shared folder (`host.file.root`; root-relative paths only). No delete, rename or move; the parent directory must already exist (`create_folder`).",
    category: "files",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Root-relative path of the file to create or overwrite, e.g. " +
            "\"reports/digest.md\". Parent directory must already exist.",
        },
        content: {
          type: "string",
          description:
            "Complete new file body (UTF-8 text), or the text to append when mode is \"append\".",
        },
        mode: {
          type: "string",
          enum: ["overwrite", "append"],
          description:
            "\"overwrite\" (default) replaces the file atomically; \"append\" " +
            "adds content at the end without rewriting and is not atomic.",
        },
      },
      required: ["path", "content"],
    },
    build: buildWriteFileTool,
  },
  {
    name: "download_file",
    displayName: "Download file to shared folder",
    // A download is a write, so it is its own toggle: an agent with
    // write_file can produce bytes, but only an agent with download_file
    // can pull them in from the public internet.
    description:
      "Download one public HTTPS file into the mounted shared folder. Bytes stay on disk — they never enter the conversation.",
    category: "files",
    input_schema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Absolute https:// URL of the file to fetch.",
        },
        target_path: {
          type: "string",
          description:
            "Root-relative destination including the file name, e.g. " +
            "\"inbox/debian/db5.3_5.3.28+dfsg2-9.dsc\".",
        },
        overwrite: {
          type: "boolean",
          default: false,
          description: "Replace an existing file at target_path.",
        },
      },
      required: ["url", "target_path"],
    },
    build: buildDownloadFileTool,
  },
  {
    name: "run_local_command",
    displayName: "Run local command",
    // Mounting this also brings `read_local_command_output` and
    // `stop_local_command` for background tasks.
    description:
      "Execute non-interactive shell commands on the local host (Nango Desktop only; strict env allowlist blocks secrets and `.env` access).",
    category: "files",
    input_schema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Non-interactive shell command to execute on the local host.",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory (defaults to host.file.root; relative paths resolve inside host.file.root).",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 600,
          default: 60,
          description: "Execution timeout in seconds (1-600). Ignored when background is true.",
        },
        shell: {
          type: "string",
          enum: ["auto", "powershell", "cmd", "bash", "zsh", "sh"],
          default: "auto",
          description: "Optional shell interpreter override.",
        },
        background: {
          type: "boolean",
          default: false,
          description: "Start a long-running command in the background and return a taskId immediately.",
        },
      },
      required: ["command"],
    },
    build: buildRunLocalCommandTool,
  },
  {
    name: "generate_html_page",
    displayName: "Generate HTML page",
    description:
      "Generate a complete HTML page and render it in a sandboxed iframe for rich visual content.",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        html: {
          type: "string",
          description: "Complete HTML source body to render.",
        },
        title: {
          type: "string",
          description: "Document title.",
        },
      },
      required: ["html"],
    },
    build: buildGenerateHtmlPageTool,
  },
  {
    name: "generate_bento_slides",
    displayName: "Bento presentation slides",
    // CONTRACT: Single capability toggle per product UX decision. In BuiltinAgentEditor,
    // this single entry mounts both `generate_bento_slides` and `edit_bento_slides`.
    // The input_schema below covers deck generation; `edit_bento_slides` schema is
    // registered via the `bundled` property and expanded in listWorkflowToolDescriptors().
    description:
      "Generate and incrementally edit Bento presentation slide decks (create, delete, replace, and insert/append slides).",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        outcome_id: {
          type: "string",
          description: "Unique identifier for this slide deck outcome.",
        },
        title: {
          type: "string",
          description: "Presentation title.",
        },
        description: {
          type: "string",
          description: "Optional summary of the slide deck.",
        },
        doc: {
          type: "object",
          description:
            "Bento slides JSON document with format 'bento/slides' and slides array.",
          properties: {
            format: {
              type: "string",
              description: "Format identifier, defaults to 'bento/slides'",
            },
            slides: {
              type: "array",
              items: { type: "object" },
              description: "Array of slide objects.",
            },
          },
          required: ["slides"],
        },
      },
      required: ["outcome_id", "title", "doc"],
    },
    bundled: [
      {
        name: "edit_bento_slides",
        displayName: "edit_bento_slides",
        description:
          "Incrementally edit Bento presentation slide decks (delete, replace, or insert slides).",
        category: "outcomes",
        input_schema: {
          type: "object",
          properties: {
            outcome_id: {
              type: "string",
              description: "Target slide deck outcome identifier.",
            },
            action: {
              type: "string",
              enum: ["delete", "replace", "insert"],
              description: "Edit action to perform: delete, replace, or insert.",
            },
            target_slide_ids: {
              type: "array",
              items: { type: "string" },
              description:
                "Slide IDs to target: for delete/replace, existing slide IDs; for insert, anchor slide ID (or '0' for start).",
            },
            slides: {
              type: "array",
              items: { type: "object" },
              description:
                "New slide definitions required for replace and insert actions.",
            },
          },
          required: ["outcome_id", "action"],
        },
      },
    ],
    build: () => [buildGenerateBentoSlidesTool(), buildEditBentoSlidesTool()],
  },
  {
    name: "web_search",
    displayName: "Web search",
    description:
      "Search the public web via a configured search engine (SearXNG, Jina, Exa, Tavily, or Brave).",
    category: "search",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search engine query string.",
        },
        topK: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          default: 5,
          description: "Number of search results to return (1-10).",
        },
        report: {
          type: "boolean",
          default: true,
          description:
            "Whether the results become a card in the user's Outcomes panel. " +
            "true (default) for user-facing searches; false for intermediate " +
            "searches feeding subsequent steps (no card, no [N] citations).",
        },
      },
      required: ["query"],
    },
    build: buildWebSearchTool,
  },
  {
    name: "repeat_tool",
    displayName: "Repeat tool (Interval runner)",
    description:
      "Repeat the execution of an MCP or server tool at intervals (5-30s) until a condition is met, max_count is reached, or timeout occurs (5-60s). First execution happens immediately (or after initial_delay_sec); returns ONLY the final latest result.",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        tool_name: {
          type: "string",
          description: "The name of the tool to execute repeatedly.",
        },
        tool_args: {
          type: "object",
          description: "Arguments to pass to the target tool on each execution.",
        },
        interval_sec: {
          type: "number",
          minimum: 5,
          maximum: 30,
          default: 5,
          description: "Interval in seconds between executions (min: 5, max: 30, default: 5).",
        },
        initial_delay_sec: {
          type: "number",
          minimum: 0,
          maximum: 60,
          default: 0,
          description: "Optional initial delay in seconds before the first execution (min: 0, max: 60, default: 0).",
        },
        timeout_sec: {
          type: "number",
          minimum: 5,
          maximum: 60,
          default: 60,
          description: "Maximum total duration in seconds for this call (min: 5, max: 60, default: 60).",
        },
        max_count: {
          type: "integer",
          minimum: 1,
          maximum: 12,
          description: "Optional maximum number of times to execute (1-12).",
        },
        stop_condition: {
          type: "object",
          properties: {
            field: { type: "string", description: "Dot-path in the result to inspect." },
            equals: { description: "Stop when field strictly equals this value." },
            not_equals: { description: "Stop when field is no longer this value." },
            one_of: { type: "array", description: "Stop when field matches any of these values." },
            contains: { type: "string", description: "Stop when output text contains this substring." },
          },
          description: "Condition that terminates execution early when satisfied.",
        },
      },
      required: ["tool_name"],
    },
    build: () => buildRepeatTool({ getTool: () => undefined }),
  },
];

export const WORKFLOW_AMBIENT_TOOLS: readonly BuiltinToolDescriptor[] = [
  {
    name: "get_current_datetime",
    displayName: "get_current_datetime",
    description: "Get current system date and time",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        timezone: {
          type: "string",
          description:
            "Optional IANA timezone to report in (e.g. 'America/New_York'). Omit to use default.",
        },
      },
    },
  },
  {
    name: "extract_dataset_by_sql",
    displayName: "extract_dataset_by_sql",
    description: "Execute SQL query and extract dataset",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        dataSourceName: {
          type: "string",
          description: "Target database data source identifier.",
        },
        sql: {
          type: "string",
          description: "SQL query to execute for dataset extraction.",
        },
        datasetName: {
          type: "string",
          description: "Optional dataset handle name for downstream referencing.",
        },
      },
      required: ["dataSourceName", "sql"],
    },
  },
  {
    name: "run_skill_script",
    displayName: "run_skill_script",
    description: "Execute a skill script",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill name.",
        },
        filename: {
          type: "string",
          description: "Script filename under scripts/.",
        },
        datasets: {
          type: "array",
          items: { type: "string" },
          description: "Cached dataset names to mount at ./tmp/data/<name>/ in the sandbox cwd.",
        },
      },
      required: ["name", "filename"],
    },
  },
  {
    name: "run_skill_script_on_ssh",
    displayName: "run_skill_script_on_ssh",
    description: "Execute a reviewed skill script on a bound SSH host",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill name.",
        },
        filename: {
          type: "string",
          description: "Script filename listed in scripts-on-ssh.",
        },
        serverName: {
          type: "string",
          description: "Slug of a bound SSH server.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Positional arguments: $1, $2, ... for .sh; sys.argv[1:] for .py.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Wall-clock timeout in SECONDS (1-300). Default 60.",
        },
      },
      required: ["name", "filename", "serverName"],
    },
  },
  {
    name: "get_skill",
    displayName: "get_skill",
    description: "Retrieve skill content and metadata",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill identifier.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "list_skill_files",
    displayName: "list_skill_files",
    description: "List helper files under a folder inside a skill",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill identifier.",
        },
        folder: {
          type: "string",
          description: "Folder prefix inside the skill (e.g. 'references', 'scripts', or '.' for root).",
        },
      },
      required: ["name", "folder"],
    },
  },
  {
    name: "get_skill_file",
    displayName: "get_skill_file",
    description: "Retrieve a specific skill file",
    category: "outcomes",
    input_schema: {
      type: "object",
      properties: {
        skillName: {
          type: "string",
          description: "Skill identifier.",
        },
        filePath: {
          type: "string",
          description: "Relative file path inside the skill directory.",
        },
      },
      required: ["skillName", "filePath"],
    },
  },
];

const BY_NAME: ReadonlyMap<string, BuiltinToolEntry> = new Map(
  BUILTIN_TOOLS.map((t) => [t.name, t]),
);

/** Look up an entry by slug. Returns null when the slug is unknown
 *  (forward-compat: an old DB row pointing to a removed tool just gets
 *  dropped on dispatch instead of crashing the run — including the
 *  legacy `extract_dataset_by_sql` rows from before that tool moved
 *  to auto-mount). */
export function findBuiltinTool(name: string): BuiltinToolEntry | null {
  return BY_NAME.get(name) ?? null;
}

/** True iff `name` corresponds to a registered built-in tool. */
export function isKnownBuiltinTool(name: string): boolean {
  return BY_NAME.has(name);
}

/** Public, client-safe projection of the catalog (no `build` factories
 *  to avoid bundling server-only modules into the editor). */
export interface BuiltinToolDescriptor {
  name: string;
  displayName: string;
  description: string;
  category: BuiltinToolCategory;
  input_schema?: Record<string, unknown>;
}

export function listBuiltinToolDescriptors(): BuiltinToolDescriptor[] {
  return BUILTIN_TOOLS.map((t) => ({
    name: t.name,
    displayName: t.displayName,
    description: t.description,
    category: t.category,
    input_schema: t.input_schema,
  }));
}

export function listWorkflowToolDescriptors(): BuiltinToolDescriptor[] {
  const result: BuiltinToolDescriptor[] = [];
  for (const t of BUILTIN_TOOLS) {
    result.push({
      name: t.name,
      displayName: t.displayName,
      description: t.description,
      category: t.category,
      input_schema: t.input_schema,
    });
    if (t.bundled && t.bundled.length > 0) {
      result.push(...t.bundled);
    }
  }
  result.push(...WORKFLOW_AMBIENT_TOOLS);
  return result;
}
