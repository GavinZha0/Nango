import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    strictTags: true,
    tags: [
      { name: "slow", description: "Pyodide warm-up, DuckDB, or large fixtures", timeout: 60_000 },
      { name: "live", description: "Real LLM providers, public MCP servers, or remote hosts" },
    ],
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["packages/*/tests/**/*.test.ts", "packages/domains/*/tests/**/*.test.ts"],
          testTimeout: 15_000,
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          pool: "forks",
          include: ["tests/integration/**/*.test.ts"],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
