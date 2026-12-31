import { join } from "node:path";
import { expect, test as setup } from "@playwright/test";
import {
  E2E_BASELINE_CRED_NAME,
  E2E_BASELINE_MODEL,
  E2E_FAKE_LLM_BASE_URL,
  E2E_USER_EMAIL,
  E2E_USER_NAME,
  E2E_USER_PASSWORD,
} from "./constants";

setup(
  "initialize admin account, seed baseline LLM/agent, and save auth state",
  async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Create Admin Account" })).toBeVisible();

    await page.getByLabel(/Email/).fill(E2E_USER_EMAIL);
    await page.getByLabel(/Name/).fill(E2E_USER_NAME);
    await page.getByLabel(/^Password/).fill(E2E_USER_PASSWORD);
    await page.getByLabel(/Confirm Password/).fill(E2E_USER_PASSWORD);
    await page.getByRole("button", { name: "Create Admin Account" }).click();

    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
    await expect(page.getByText(E2E_USER_NAME)).toBeVisible();

    // Seed read-only baseline LLM credential and supervisor agent pointing at the local fake LLM.
    const credRes = await page.request.post("/api/credentials", {
      data: {
        name: E2E_BASELINE_CRED_NAME,
        serviceType: "llm",
        authType: "api_key",
        provider: "openai",
        payload: { key: "sk-e2e-fake-llm-123456" },
        metadata: { apiProtocol: "openai-compatible", baseUrl: E2E_FAKE_LLM_BASE_URL },
      },
    });
    expect(credRes.ok()).toBe(true);

    const agentRes = await page.request.put("/api/workspace/agents/supervisor", {
      data: {
        name: "Supervisor",
        role: "supervisor",
        strategy: "react",
        allowWrites: false,
        credentialId: E2E_BASELINE_CRED_NAME,
        model: E2E_BASELINE_MODEL,
        systemPrompt: "Assist the user concisely.",
      },
    });
    expect(agentRes.ok()).toBe(true);

    const statePath = join(process.env.NANGO_E2E_ROOT!, "auth-state.json");
    await page.context().storageState({ path: statePath });
  },
);
