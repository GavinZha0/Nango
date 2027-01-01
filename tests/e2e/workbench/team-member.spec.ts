import { expect, test } from "../fixtures";

test.describe("team member onboarding & isolation", () => {
  test("forces temporary password change on first login and isolates board and admin nav", async ({
    page,
    browser,
    uid,
  }) => {
    const email = `${uid("member")}@example.com`;
    const tempPassword = "TempPassword123!";
    const newPassword = "MemberNewPassword123!";

    const createRes = await page.request.post("/api/auth/users", {
      data: {
        email,
        displayName: "Team Member",
        tempPassword,
        role: "member",
      },
    });
    expect(createRes.status()).toBe(201);
    const { item: createdUser } = (await createRes.json()) as { item: { userId: string } };

    // Open a clean unauthenticated browser context for the member.
    const memberCtx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const memberPage = await memberCtx.newPage();

    try {
      await memberPage.goto("/");
      await expect(memberPage.getByRole("heading", { name: "Sign in to Nango" })).toBeVisible();

      await memberPage.getByLabel(/Email/).fill(email);
      await memberPage.getByLabel(/^Password/).fill(tempPassword);
      await memberPage.getByRole("button", { name: "Sign in" }).click();

      // Mandatory password change screen appears before workbench access.
      await expect(
        memberPage.getByRole("heading", { name: "Change Temporary Password" }),
      ).toBeVisible();
      await memberPage.getByLabel(/Temporary Password/).fill(tempPassword);
      await memberPage.getByLabel(/New Password/).fill(newPassword);
      await memberPage.getByLabel(/Confirm Password/).fill(newPassword);
      await memberPage.getByRole("button", { name: /Update Password|Save|Continue/i }).click();

      // Member enters workbench with isolated empty task board and no admin-only navigation items.
      await expect(memberPage.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
      await expect(memberPage.getByText("Team Member")).toBeVisible();
      await expect(memberPage.getByText("No background tasks yet.")).toBeVisible();
      await expect(memberPage.getByTitle("Users")).toHaveCount(0);
      await expect(memberPage.getByTitle("Audit")).toHaveCount(0);
    } finally {
      await memberCtx.close();
      await page.request.delete(`/api/auth/users/${encodeURIComponent(createdUser.userId)}`);
    }
  });
});
