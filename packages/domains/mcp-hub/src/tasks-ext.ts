import type { DetailedTask } from "@modelcontextprotocol/client/ext/tasks";

export interface TrackedMcpTask {
  taskId: string;
  toolName?: string;
  status: DetailedTask["status"];
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  pollIntervalMs?: number;
  latest: DetailedTask;
  snapshots: {
    initial?: unknown;
    firstStatus?: DetailedTask;
    final?: DetailedTask;
  };
}

export function isTerminalMcpTaskStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

// Per-user, per-server MCP Task tracker keeping at most 3 milestone snapshots per task.
export class McpTaskTracker {
  private readonly tasks = new Map<string, Map<string, TrackedMcpTask>>();

  private scopeKey(serverId: string, userId?: string): string {
    return `${serverId}::${userId ?? ""}`;
  }

  getMap(serverId: string, userId?: string): Map<string, TrackedMcpTask> | undefined {
    return this.tasks.get(this.scopeKey(serverId, userId));
  }

  remember(
    serverId: string,
    userId: string | undefined,
    latest: DetailedTask,
    opts?: { toolName?: string; initial?: unknown },
  ): TrackedMcpTask {
    const key = this.scopeKey(serverId, userId);
    let map = this.tasks.get(key);
    if (!map) {
      map = new Map();
      this.tasks.set(key, map);
    }
    const existing = map.get(latest.taskId);
    const snapshots: TrackedMcpTask["snapshots"] = { ...(existing?.snapshots ?? {}) };
    if (opts?.initial !== undefined && snapshots.initial === undefined) {
      snapshots.initial = opts.initial;
    }
    if (isTerminalMcpTaskStatus(latest.status)) {
      snapshots.final = latest;
    } else if (opts?.initial === undefined && snapshots.firstStatus === undefined) {
      snapshots.firstStatus = latest;
    }
    const record: TrackedMcpTask = {
      taskId: latest.taskId,
      toolName: opts?.toolName ?? existing?.toolName,
      status: latest.status,
      statusMessage: latest.statusMessage,
      createdAt: latest.createdAt ?? existing?.createdAt,
      lastUpdatedAt: latest.lastUpdatedAt,
      pollIntervalMs: latest.pollIntervalMs,
      latest,
      snapshots,
    };
    map.set(latest.taskId, record);
    return record;
  }

  listSorted(serverId: string, userId?: string): TrackedMcpTask[] {
    const map = this.getMap(serverId, userId);
    if (!map) return [];
    return [...map.values()].sort((a, b) =>
      (b.lastUpdatedAt ?? b.createdAt ?? "").localeCompare(a.lastUpdatedAt ?? a.createdAt ?? ""),
    );
  }

  deleteServer(serverId: string): void {
    for (const key of this.tasks.keys()) {
      if (key === serverId || key.startsWith(`${serverId}::`)) {
        this.tasks.delete(key);
      }
    }
  }

  clear(): void {
    this.tasks.clear();
  }
}
