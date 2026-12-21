import { expect, test } from "@playwright/test";
import { E2E_USER_NAME } from "../constants";

test.describe("workbench chat", () => {
  test("streams response over WebSocket and updates task board", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Nango Workbench" })).toBeVisible();
    await expect(page.getByText(E2E_USER_NAME)).toBeVisible();
    await expect(page.getByText("Live")).toBeVisible();

    const chatInput = page.getByPlaceholder("Message Nango…");
    await chatInput.fill("Hello from modular E2E");
    await page.getByRole("button", { name: "Send" }).click();

    await expect(page.getByText(/Received: Hello from modular E2E/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Hello from modular E2E/ })).toBeVisible();
  });
});
