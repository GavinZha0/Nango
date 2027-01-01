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
    // Foreground chat does not clutter the default Background tasks tab, but appears under All.
    await expect(page.getByRole("button", { name: /Hello from shared fake LLM/ })).toHaveCount(0);
    await page.getByRole("tab", { name: /^All/ }).click();
    await expect(page.getByRole("button", { name: /Hello from shared fake LLM/ })).toBeVisible();

    const reqs = await fakeLlm.requests();
    expect(reqs.length).toBeGreaterThanOrEqual(1);

    await page.reload();
    await expect(page.getByText(/Echo: Hello from shared fake LLM/)).toBeVisible();
    await expect(page.getByTestId("notification-unread-badge")).toHaveCount(0);
  });

  test("shows background task notifications in the header bell, navigates to task, and persists read state", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Notifications" })).toBeVisible();
    await expect(page.getByTestId("notification-unread-badge")).toHaveCount(0);

    const schedId = "e2e-notify-sched";
    const saveRes = await page.request.put(`/api/workspace/schedules/${schedId}`, {
      data: {
        name: "E2E Notify Check",
        enabled: true,
        targetType: "agent",
        targetId: "supervisor",
        goal: "Run background check for bell notification",
        startAt: new Date(Date.now() + 3_600_000).toISOString(),
        intervalValue: 1,
        intervalUnit: "day",
        timezone: "UTC",
      },
    });
    expect(saveRes.ok()).toBe(true);

    try {
      const runRes = await page.request.post(`/api/workspace/schedules/${schedId}/run`, {
        data: {},
      });
      expect(runRes.ok()).toBe(true);
      const { task } = (await runRes.json()) as { task: { id: string } };

      await expect(page.getByTestId("notification-unread-badge")).toHaveText("1");

      await page.getByRole("button", { name: "Notifications" }).click();
      const item = page.getByRole("menuitem", { name: /E2E Notify Check/ });
      await expect(item).toBeVisible();
      await item.click();

      await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}$`));
      await expect(page.getByRole("heading", { name: /E2E Notify Check/ })).toBeVisible();
      await expect(page.getByRole("heading", { name: /Runs \(1\)/ })).toBeVisible();
      await expect(page.getByTestId("notification-unread-badge")).toHaveCount(0);

      await page.reload();
      await expect(page.getByTestId("notification-unread-badge")).toHaveCount(0);
    } finally {
      await page.request.delete(`/api/workspace/schedules/${schedId}`);
    }
  });
});
