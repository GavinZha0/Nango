import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KERNEL_SECURITY_CHECKPOINTS } from "@nango/kernel";
import {
  SECURITY_CHECKPOINTS,
  SECURITY_CHECKPOINT_MAP,
  type SecurityCheckpointId,
} from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { RUNTIME_SECURITY_CHECKPOINTS, createRuntime } from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-guardrails-catalog-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("guardrails checkpoint catalog (drift test)", () => {
  it("defines 13 unique checkpoints and keeps every guard and non-planned I/C/C* node wired", async () => {
    expect(SECURITY_CHECKPOINTS).toHaveLength(13);
    expect(SECURITY_CHECKPOINT_MAP.size).toBe(13);

    const rootDir = makeTemp();
    const rt = await createRuntime({
      homeDir: rootDir,
      spaceDir: join(rootDir, "space"),
      dataDir: join(rootDir, "data"),
      watchWorkspace: false,
      startTriggers: false,
    });

    try {
      const guards = rt.kernel.security.listGuards();
      const guardIds = new Set(guards.map((g) => g.id));

      // All domain guards are registered automatically through ToolProvider.guards().
      expect(guardIds).toEqual(
        new Set([
          "shell-policy",
          "ssh-hard",
          "ssh-policy",
          "sql-hard",
          "sql-policy",
          "sandbox-hard",
          "memory-poisoning",
        ]),
      );

      // 1. Every registered guard must reference a valid catalog checkpoint.
      for (const guard of guards) {
        expect(
          SECURITY_CHECKPOINT_MAP.has(guard.checkpoint),
          `Unknown checkpoint '${guard.checkpoint}' on guard '${guard.id}'`,
        ).toBe(true);
      }

      // 2. Every non-planned I / C / C* node in the catalog must have an implementation.
      const implemented = new Set<SecurityCheckpointId>([
        ...KERNEL_SECURITY_CHECKPOINTS,
        ...RUNTIME_SECURITY_CHECKPOINTS,
        ...guards.map((g) => g.checkpoint),
      ]);

      for (const node of SECURITY_CHECKPOINTS) {
        if (node.planned || node.kind === "P") continue;
        expect(
          implemented.has(node.id),
          `Non-planned ${node.kind} checkpoint '${node.id}' has no declared implementation`,
        ).toBe(true);
      }
    } finally {
      await rt.stop();
    }
  });

  it("keeps runtime/src/guardrails/index.ts free of hardcoded domain tool names", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/guardrails/index.ts"), "utf8");
    for (const toolName of [
      "run_ssh_command",
      "run_cmd",
      "extract_dataset_by_sql",
      "run_code",
      "memory-poisoning",
    ]) {
      expect(src).not.toContain(toolName);
    }
  });
});
