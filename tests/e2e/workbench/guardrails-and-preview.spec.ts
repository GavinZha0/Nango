import { expect, test } from "@playwright/test";

test.describe("agent prompt preview, guardrails, and blocked input recovery", () => {
  test("opens agent editor prompt preview and switches between Blocks and Full Text", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();

    // Ensure a saved built-in agent exists via API so the Prompt Preview tab is available.
    const putRes = await page.request.put("/api/workspace/agents/preview-agent", {
      data: {
        name: "Preview Agent",
        role: "specialist",
        strategy: "plan_execute",
        systemPrompt: "You plan and verify deployments.",
        credentialId: "llm-mock",
        model: "gpt-4o",
      },
    });
    expect(putRes.ok()).toBe(true);

    // Navigate to Agents view, refresh/open the agent, and open Prompt Preview.
    await page.reload();
    await page.getByRole("button", { name: "Agents" }).click();
    await page
      .getByRole("button", { name: /Preview Agent/i })
      .first()
      .click();

    await page.getByRole("button", { name: "Prompt Preview" }).click();
    await expect(page.getByText(/\d+ blocks/)).toBeVisible();
    await expect(page.getByText(/\d+ tools/)).toBeVisible();

    // plan_execute exposes phase switcher (planning / execution / synthesis).
    await page.getByRole("button", { name: "synthesis" }).click();
    await page.getByRole("button", { name: "Full Text" }).click();
    await expect(page.getByText(/Synthesize the plan step results/i)).toBeVisible();
  });

  test("navigates Guardrails map -> node detail -> audit -> edits input secret detection to block and verifies chat input recovery", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();

    // Open Guardrails view: Map -> Sensitive Data Protection node detail -> edit rule -> Save.
    await page.getByRole("button", { name: "Guardrails" }).click();
    await expect(page.getByRole("heading", { name: "Guardrails" })).toBeVisible();

    await page
      .getByRole("button", { name: /Sensitive Data Protection/i })
      .first()
      .click();
    const actionSelect = page.locator("select").first();
    await expect(actionSelect).toBeVisible();
    await actionSelect.selectOption("block");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);

    // Send a message containing a secret key in chat: server rejects it, input stays preserved for editing.
    const chatInput = page.getByPlaceholder(/^Message /);
    const blockedText = "Here is my key sk-abcdefghijklmnopqrstuvwxyz1234";
    await chatInput.fill(blockedText);
    await page.getByRole("button", { name: "Send" }).click();

    await expect(page.getByText(/Input blocked/i)).toBeVisible();
    await expect(chatInput).toHaveValue(blockedText);

    // Switch to Guardrail Hits tab and verify the blocked ingress event is recorded.
    await page.locator("main").getByRole("button", { name: "Guardrail Hits" }).click();
    await expect(page.getByText(/Blocked input/i)).toBeVisible();

    // Edit the preserved input to a clean message and verify the UI remains usable.
    await chatInput.fill("Clean message after block");
    await expect(chatInput).toHaveValue("Clean message after block");
    await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  });
});
