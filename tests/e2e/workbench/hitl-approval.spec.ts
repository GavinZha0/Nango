import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeTurn } from "@nango/testkit/fake-llm/server";
import { expect, test } from "../fixtures";

test.describe("HITL approval journey", () => {
  test("approves a write tool call in UI and writes the file, then rejects a second write", async ({
    page,
    fakeLlm,
    uid,
  }) => {
    const spaceDir = join(process.env.NANGO_E2E_ROOT!, "NangoSpace");
    const approvedFile = `${uid("hitl-ok")}.txt`;
    const rejectedFile = `${uid("hitl-no")}.txt`;

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
    const chatInput = page.getByPlaceholder(/^Message /);
    await expect(chatInput).toBeEnabled();

    // 1. Approve flow
    await fakeLlm.enqueue(
      fakeTurn.toolCall("write_file", { path: approvedFile, content: "approved-in-e2e" }),
      fakeTurn.text("Approved write completed."),
    );
    await chatInput.fill(`Write ${approvedFile}`);
    await page.getByRole("button", { name: "Send" }).click();

    const approveBtn = page.getByRole("button", { name: "Approve" });
    await expect(approveBtn).toBeVisible();
    expect(existsSync(join(spaceDir, approvedFile))).toBe(false);

    await approveBtn.click();
    await expect(page.getByText("Approved write completed.")).toBeVisible();
    expect(readFileSync(join(spaceDir, approvedFile), "utf8")).toBe("approved-in-e2e");

    // 2. Reject flow
    await fakeLlm.enqueue(
      fakeTurn.toolCall("write_file", { path: rejectedFile, content: "must-not-exist" }),
      fakeTurn.text("Rejected write cancelled."),
    );
    await chatInput.fill(`Write ${rejectedFile}`);
    await page.getByRole("button", { name: "Send" }).click();

    const rejectBtn = page.getByRole("button", { name: "Reject" });
    await expect(rejectBtn).toBeVisible();
    await rejectBtn.click();

    await expect(page.getByText("Rejected write cancelled.")).toBeVisible();
    expect(existsSync(join(spaceDir, rejectedFile))).toBe(false);
  });
});
