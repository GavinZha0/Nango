import { fakeTurn } from "@nango/testkit/fake-llm/server";
import { expect, test } from "../fixtures";

test.describe("canvas and artifacts lifecycle", () => {
  test("renders canvas deliverable, hydrates on reload, saves/re-saves versions, and deletes artifact", async ({
    page,
    fakeLlm,
    uid,
  }) => {
    const itemId = uid("cnv");
    const folder = uid("fld");
    const title = `Query ${uid("q")}`;

    await page.goto("/");
    const chatInput = page.getByPlaceholder(/^Message /);
    await expect(chatInput).toBeEnabled();

    // 1. Agent produces a Canvas code deliverable -> Canvas auto-opens
    await fakeLlm.enqueue(
      fakeTurn.toolCall("render_code", {
        itemId,
        title,
        language: "sql",
        filename: "orders.sql",
        code: "SELECT count(*) FROM orders;",
      }),
      fakeTurn.text("Here is the SQL query in Canvas."),
    );
    await chatInput.fill("Generate an orders count query");
    await page.getByRole("button", { name: "Send" }).click();

    await expect(page.getByText("Here is the SQL query in Canvas.")).toBeVisible();
    await expect(page.getByText("render_code")).not.toBeVisible();
    await expect(page.locator(`[data-canvas-item-id="${itemId}"]`)).toBeVisible();
    await expect(page.getByText("SELECT count(*) FROM orders;")).toBeVisible();

    // 2. Reload hydrates Canvas identically from run_event, and Canvas opens from chat (no LeftRail entry)
    await page.reload();
    await expect(page.locator(`[data-canvas-item-id="${itemId}"]`)).toBeVisible();
    await page.getByRole("button", { name: "Artifacts" }).click();
    await expect(page.locator(`[data-canvas-item-id="${itemId}"]`)).not.toBeVisible();
    await page.getByRole("button", { name: new RegExp(title) }).click();
    await expect(page.locator(`[data-canvas-item-id="${itemId}"]`)).toBeVisible();

    // 3. Save as Artifact v1
    await page.getByRole("button", { name: `Save ${title}` }).click();
    await page.getByLabel("Folder").fill(folder);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();

    // 4. Agent updates the same card -> Re-save appends v2
    await fakeLlm.enqueue(
      fakeTurn.toolCall("render_code", {
        itemId,
        title,
        language: "sql",
        filename: "orders.sql",
        code: "SELECT region, count(*) FROM orders GROUP BY region;",
      }),
      fakeTurn.text("Updated the query with region grouping."),
    );
    await chatInput.fill("Group by region");
    await page.getByRole("button", { name: "Send" }).click();

    await expect(page.getByText("Updated the query with region grouping.")).toBeVisible();
    const resaveBtn = page.getByRole("button", { name: "Re-save" });
    await expect(resaveBtn).toBeVisible();
    await resaveBtn.click();
    await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();

    // 5. Open saved Artifact, toggle folder collapse, switch to v1, and delete via DeleteConfirmDialog
    await page.getByRole("button", { name: "Saved" }).click();
    await expect(page).toHaveURL(/\/artifacts\//);
    const artifactsSidebar = page.locator("main aside");
    const folderBtn = artifactsSidebar.getByRole("button", { name: new RegExp(folder) });
    const artifactBtn = artifactsSidebar.getByRole("button", { name: new RegExp(title) });
    await expect(artifactBtn).not.toBeVisible();
    await folderBtn.click();
    await expect(artifactBtn).toBeVisible();
    await folderBtn.click();
    await expect(artifactBtn).not.toBeVisible();
    await expect(
      page.getByText("SELECT region, count(*) FROM orders GROUP BY region;"),
    ).toBeVisible();

    await page.getByLabel("Artifact version").selectOption("1");
    await expect(page.getByText("SELECT count(*) FROM orders;")).toBeVisible();

    await page.getByRole("button", { name: "Delete artifact" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Select an artifact from the left")).toBeVisible();
  });
});
