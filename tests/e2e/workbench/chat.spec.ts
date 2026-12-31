import { E2E_USER_NAME } from "../constants";
import { expect, test } from "../fixtures";

test.describe("workbench chat", () => {
  test("streams response over WebSocket, updates task board, and restores history on reload", async ({
    page,
    fakeLlm,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
    await expect(page.getByText(E2E_USER_NAME)).toBeVisible();

    const chatInput = page.getByPlaceholder(/^Message /);
    await expect(chatInput).toBeEnabled();
    await chatInput.fill("Hello from shared fake LLM");
    await page.getByRole("button", { name: "Send" }).click();

    await expect(page.getByText(/Echo: Hello from shared fake LLM/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Hello from shared fake LLM/ })).toBeVisible();

    const reqs = await fakeLlm.requests();
    expect(reqs.length).toBeGreaterThanOrEqual(1);

    await page.reload();
    await expect(page.getByText(/Echo: Hello from shared fake LLM/)).toBeVisible();
  });
});
