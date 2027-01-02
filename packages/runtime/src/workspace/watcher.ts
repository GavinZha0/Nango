// Atomic-snapshot workspace manager with debounced fs.watch (zero manual cache invalidation).
import { EventEmitter } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { SecurityGateway } from "@nango/kernel";
import type { AuthorizedPath, WorkspaceSnapshot } from "@nango/shared";
import { ensureWorkspaceScaffold, loadWorkspaceSnapshot } from "./loader.js";

const IGNORED_WATCH_DIRS = new Set([".git", "artifacts", "exports", "node_modules"]);

export class WorkspaceManager extends EventEmitter {
  readonly rootDir: string;
  private snapshot: WorkspaceSnapshot;
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(rootDir: string, opts?: { scaffold?: boolean }) {
    super();
    this.rootDir = rootDir;
    if (opts?.scaffold !== false) {
      ensureWorkspaceScaffold(rootDir);
    }
    this.snapshot = loadWorkspaceSnapshot(rootDir);
  }

  getSnapshot(): WorkspaceSnapshot {
    return this.snapshot;
  }

  reload(): WorkspaceSnapshot {
    this.snapshot = loadWorkspaceSnapshot(this.rootDir);
    this.emit("updated", this.snapshot);
    return this.snapshot;
  }

  startWatching(debounceMs = 150): void {
    if (this.watcher) return;
    this.watcher = watch(this.rootDir, { recursive: true }, (_event, filename) => {
      if (filename) {
        const top = String(filename).replace(/\\/g, "/").split("/")[0];
        if (top && IGNORED_WATCH_DIRS.has(top)) return;
      }
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.reload();
      }, debounceMs);
    });
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.watcher?.close();
    this.watcher = null;
  }

  // Sync loaded agent capabilities, policy rules, and global authorized directories into SecurityGateway.
  syncSecurity(security: SecurityGateway, authorizedPaths?: readonly AuthorizedPath[]): void {
    // Keep in sync with ToolRegistry's BYPASS_ALLOWLIST_NAMESPACES so mounted core/canvas tools are not denied.
    const ALWAYS_ALLOWED_CORE_TOOLS = [
      "ask",
      "suggest_replies",
      "delegate",
      "delegate_parallel",
      "handoff",
      "update_plan",
      "submit_plan",
      "manage_memory",
      "search_sessions",
      "read_session_context",
      "read_tool_output",
      "get_current_datetime",
      "propose_page_edit",
      "discard_page_edit",
      "render_markdown",
      "render_code",
      "render_table",
      "render_image",
      "render_chart",
      "render_report",
    ] as const;
    security.replaceGrants(
      [...this.snapshot.agents.values()].map((agent) => ({
        agentId: agent.id,
        allowedTools: agent.allowedTools
          ? [
              ...new Set([
                ...agent.allowedTools,
                ...ALWAYS_ALLOWED_CORE_TOOLS,
                ...(agent.a2ui ? ["render_a2ui"] : []),
                ...(agent.html ? ["render_html", "edit_html"] : []),
                ...(agent.slides ? ["render_slides", "edit_slides"] : []),
                ...(agent.codeflow
                  ? [
                      "list_codeflows",
                      "get_codeflow",
                      "create_codeflow",
                      "patch_codeflow",
                      "validate_codeflow",
                      "run_codeflow",
                    ]
                  : []),
              ]),
            ]
          : undefined,
        deniedTools: agent.deniedTools,
        sshHosts: agent.sshHosts,
        dataSources: agent.dataSources,
        allowWrites: agent.allowWrites,
        approvalMode: agent.approvalMode,
      })),
    );
    security.setDefaultAllowWrites(this.snapshot.policies.defaultAllowWrites);
    security.setDefaultRoot(this.rootDir);
    security.setBlockedPaths(this.snapshot.policies.blockedPaths ?? []);
    // SECURITY: Protect config/, agents/, and skills/ from unattended/agent filesystem edits.
    security.setWriteProtectedPaths([
      join(this.rootDir, "config"),
      join(this.rootDir, "agents"),
      join(this.rootDir, "skills"),
      join(this.rootDir, "codeflows"),
    ]);
    security.setRules(
      this.snapshot.policies.rules.map((rule) => ({
        toolPattern: new RegExp(rule.toolPattern),
        action: rule.action,
        reason: rule.reason,
      })),
    );
    if (authorizedPaths) {
      security.setAuthorizedPaths(authorizedPaths);
    }
  }
}
