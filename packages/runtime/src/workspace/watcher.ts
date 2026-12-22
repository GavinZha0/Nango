// Atomic-snapshot workspace manager with debounced fs.watch (zero manual cache invalidation).
import { EventEmitter } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import type { SecurityGateway } from "@nango/kernel";
import type { AuthorizedPath, WorkspaceSnapshot } from "@nango/shared";
import { ensureWorkspaceScaffold, loadWorkspaceSnapshot } from "./loader.js";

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
    this.watcher = watch(this.rootDir, { recursive: true }, () => {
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
    for (const agent of this.snapshot.agents.values()) {
      security.setGrant({
        agentId: agent.id,
        allowedTools: agent.allowedTools,
        deniedTools: agent.deniedTools,
        allowWrites: agent.allowWrites,
        approvalMode: agent.approvalMode,
      });
    }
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
