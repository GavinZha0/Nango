import { randomBytes } from "node:crypto";
import { test as base } from "@playwright/test";
import type { FakeLlmTurn, RecordedLlmRequest } from "@nango/testkit/fake-llm/server";
import { E2E_FAKE_LLM_ORIGIN } from "./constants";

export interface FakeLlmControl {
  enqueue(...turns: FakeLlmTurn[]): Promise<void>;
  requests(): Promise<RecordedLlmRequest[]>;
  reset(): Promise<void>;
}

function createFakeLlmControl(): FakeLlmControl {
  return {
    async enqueue(...turns) {
      const res = await fetch(`${E2E_FAKE_LLM_ORIGIN}/__enqueue`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turns }),
      });
      if (!res.ok) throw new Error(`fake-llm /__enqueue failed: HTTP ${res.status}`);
    },
    async requests() {
      const res = await fetch(`${E2E_FAKE_LLM_ORIGIN}/__requests`);
      if (!res.ok) throw new Error(`fake-llm /__requests failed: HTTP ${res.status}`);
      const json = (await res.json()) as { requests: RecordedLlmRequest[] };
      return json.requests;
    },
    async reset() {
      const res = await fetch(`${E2E_FAKE_LLM_ORIGIN}/__reset`, { method: "POST" });
      if (!res.ok) throw new Error(`fake-llm /__reset failed: HTTP ${res.status}`);
    },
  };
}

export const test = base.extend<{
  fakeLlm: FakeLlmControl;
  uid: (prefix?: string) => string;
}>({
  fakeLlm: async ({ request: _req }, use) => {
    const ctrl = createFakeLlmControl();
    await ctrl.reset();
    await use(ctrl);
    await ctrl.reset();
  },
  uid: async ({ request: _req }, use) => {
    await use((prefix = "e2e") => `${prefix}-${randomBytes(4).toString("hex")}`);
  },
});

export { expect } from "@playwright/test";
