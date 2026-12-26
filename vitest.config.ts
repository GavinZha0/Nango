import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "packages/*/tests/**/*.test.ts",
      "packages/domains/*/tests/**/*.test.ts",
      "tests/integration/**/*.test.ts",
    ],
    testTimeout: 30_000,
  },
});
