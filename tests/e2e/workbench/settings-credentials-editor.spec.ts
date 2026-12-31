import { expect, test } from "@playwright/test";
import { E2E_USER_PASSWORD } from "../constants";

test.describe("credentials, settings, and agent editor", () => {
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
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByText("DeepSeek Test")).toBeVisible();
    await expect(page.getByText("…4321")).toBeVisible();

    await page.getByRole("button", { name: "Unlock Secrets" }).click();
    await page.getByPlaceholder("Confirm login password").fill(E2E_USER_PASSWORD);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.getByRole("button", { name: /Lock$/ })).toBeVisible();
    await expect(page.getByTitle("Copy secret").first()).toBeVisible();

    // 2. Settings: update MCP discovery timeout and persist
    await page.getByTitle("Settings").click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    const timeoutInput = page.locator("#cfg_mcp\\.discovery_timeout_sec");
    await timeoutInput.fill("25");
    await page.getByRole("button", { name: /^Save \(1\)$/ }).click();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();

    // 3. Agents editor: create built-in agent with auto-generated slug ID and persist across reload
    await page.getByTitle("Agents").click();
    await page.getByRole("button", { name: "New Built-in Agent" }).click();
    await page.locator("#agent-name").fill("QA Bot");
    await page.locator("#agent-cred").selectOption("DeepSeek Test");
    await page.locator("#agent-model").fill("deepseek-chat");
    await page.locator("textarea").first().fill("Verify all changes carefully.");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Reload page -> URL preserves /agents/qa-bot and agent is still listed in ~/Nango/space/
    await expect(page).toHaveURL(/\/agents\/qa-bot$/);
    await page.reload();
    await expect(page).toHaveURL(/\/agents\/qa-bot$/);
    await expect(page.getByRole("button", { name: /QA Bot/ }).first()).toBeVisible();
  });
});
