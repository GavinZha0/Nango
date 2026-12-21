import { join } from "node:path";
import { expect, test as setup } from "@playwright/test";
import { E2E_USER_NAME, E2E_USER_PASSWORD } from "./constants";

setup("initialize local account and save auth state", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create Local Account" })).toBeVisible();

  await page.getByLabel("Name", { exact: true }).fill(E2E_USER_NAME);
  await page.getByLabel("Password", { exact: true }).fill(E2E_USER_PASSWORD);
  await page.getByLabel("Confirm Password").fill(E2E_USER_PASSWORD);
  await page.getByRole("button", { name: "Get Started" }).click();

  await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
  await expect(page.getByText(E2E_USER_NAME)).toBeVisible();

  const statePath = join(process.env.NANGO_E2E_ROOT!, "auth-state.json");
  await page.context().storageState({ path: statePath });
});
