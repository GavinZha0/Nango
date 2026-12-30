import { expect, test } from "@playwright/test";

test.describe("users management", () => {
  test("creates user, updates role, resets password with generated temp password, toggles status, and deletes user", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();

    // Open standalone Users page from the bottom left toolbar
    await page.getByTitle("Users").click();
    await expect(page).toHaveURL(/\/users$/);
    await expect(page.getByRole("heading", { name: "Users" })).toBeVisible();

    const email = "teammate.e2e@example.com";

    // Create new user
    await page.getByRole("button", { name: "Add User" }).click();
    await expect(page.getByRole("heading", { name: "Add User" })).toBeVisible();
    await page.locator("#new_user_email").fill(email);
    await page.locator("#new_user_name").fill("Teammate E2E");
    await page.locator("#new_user_pass").fill("init-temp-123");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    const row = page.locator("tr", { hasText: email });
    await expect(row).toBeVisible();
    await expect(row.getByText("Teammate E2E")).toBeVisible();
    await expect(row.getByText("Temp Password")).toBeVisible();

    // Promote Member -> Admin and verify persistence across reload
    const roleSelect = row.getByLabel(`Role for ${email}`);
    await expect(roleSelect).toHaveValue("member");
    await roleSelect.selectOption("admin");
    await expect(roleSelect).toHaveValue("admin");

    await page.reload();
    await expect(page).toHaveURL(/\/users$/);
    const reloadedRow = page.locator("tr", { hasText: email });
    await expect(reloadedRow.getByLabel(`Role for ${email}`)).toHaveValue("admin");

    // Demote Admin -> Member
    await reloadedRow.getByLabel(`Role for ${email}`).selectOption("member");
    await expect(reloadedRow.getByLabel(`Role for ${email}`)).toHaveValue("member");

    // Reset password -> confirm -> generated temporary password modal
    await reloadedRow.getByTitle("Reset Password").click();
    const resetDialog = page.getByRole("dialog");
    await expect(resetDialog.getByRole("heading", { name: "Reset Password" })).toBeVisible();
    await resetDialog.getByRole("button", { name: "Reset Password", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Temporary Password Generated" })).toBeVisible();
    const generated = await page.getByTestId("generated-temp-password").textContent();
    expect(generated?.trim().length).toBe(12);
    await page.getByRole("button", { name: "Done", exact: true }).click();

    // Disable & re-enable
    await reloadedRow.getByRole("button", { name: "Disable" }).click();
    await expect(reloadedRow.getByText("Disabled")).toBeVisible();
    await reloadedRow.getByRole("button", { name: "Enable" }).click();
    await expect(reloadedRow.getByText("Temp Password")).toBeVisible();

    // Delete user via unified DeleteConfirmDialog
    await reloadedRow.getByTitle("Delete").click();
    const deleteDialog = page.getByRole("alertdialog");
    await expect(deleteDialog.getByRole("heading", { name: "Delete User" })).toBeVisible();
    await deleteDialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(reloadedRow).toHaveCount(0);
  });
});
