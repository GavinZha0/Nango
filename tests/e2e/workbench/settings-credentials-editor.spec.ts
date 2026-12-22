import { expect, test } from "@playwright/test";
import { E2E_USER_PASSWORD } from "../constants";

test.describe("credentials, settings, and co-editing", () => {
  test("creates & reveals credential, updates settings, and saves a file-backed agent", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();

    // 1. Credentials: filter pill bar + category-locked New Credential modal + Unlock Secrets
    await page.getByTitle("Credentials").click();
    await expect(page.getByRole("heading", { name: "Credentials" })).toBeVisible();

    await page.getByRole("button", { name: "New Credential" }).click();
    await expect(page.getByRole("heading", { name: "New LLM Credential" })).toBeVisible();
    await page.getByRole("button", { name: /DeepSeek/ }).click();
    await page.getByPlaceholder("e.g. OpenAI Main").fill("DeepSeek Test");
    await page.getByPlaceholder("Paste API key").fill("sk-e2e-secret-4321");
    await page.getByRole("button", { name: "Save Credential" }).click();

    await expect(page.getByText("DeepSeek Test")).toBeVisible();
    await expect(page.getByText("…4321")).toBeVisible();

    await page.getByRole("button", { name: "Unlock Secrets" }).click();
    await page.getByPlaceholder("Confirm login password").fill(E2E_USER_PASSWORD);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.getByRole("button", { name: /Lock$/ })).toBeVisible();
    await expect(page.getByTitle("Copy secret")).toBeVisible();

    // 2. Settings: update shell timeout and persist
    await page.getByTitle("Settings").click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await page.locator("#cfg_host\\.shell\\.timeout_sec").fill("45");
    await page.getByRole("button", { name: "Save Settings" }).click();
    await expect(page.getByText(/Settings saved/)).toBeVisible();

    // 3. Agents co-editor: create agent, edit prompt -> amber Save -> persists across reload
    await page.getByTitle("Agents").click();
    await page.getByTitle("New agent").click();
    await page.getByPlaceholder("New agent id…").fill("qa-bot");
    await page.getByRole("button", { name: "Add" }).click();

    await page.getByLabel("System Prompt").fill("Verify all changes carefully.");
    await expect(page.getByText("Pending Changes (1)")).toBeVisible();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Pending Changes")).toHaveCount(0);

    // Reload page -> URL preserves /agents/qa-bot and agent is still listed in ~/NangoSpace/
    await expect(page).toHaveURL(/\/agents\/qa-bot$/);
    await page.reload();
    await expect(page).toHaveURL(/\/agents\/qa-bot$/);
    await expect(page.getByRole("button", { name: /qa-bot/ })).toBeVisible();
  });
});
