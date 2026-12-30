import { expect, test } from "@playwright/test";
import { E2E_USER_EMAIL, E2E_USER_NAME, E2E_USER_PASSWORD } from "../constants";

test.describe("auth", () => {
  test("rejects wrong password, signs in with valid password, and signs out", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sign in to Nango" })).toBeVisible();

    await page.getByLabel(/Email/).fill(E2E_USER_EMAIL);
    await page.getByLabel(/^Password/).fill("wrong-pass");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText(/Invalid email or password|Invalid password/i)).toBeVisible();

    await page.getByLabel(/^Password/).fill(E2E_USER_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
    await expect(page.getByText(E2E_USER_NAME)).toBeVisible();

    await page.getByRole("button", { name: new RegExp(E2E_USER_NAME) }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in to Nango" })).toBeVisible();
  });
});
