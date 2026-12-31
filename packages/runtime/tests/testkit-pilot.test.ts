import { existsSync } from "node:fs";
import { scriptedModel, turn } from "@nango/testkit/llm";
import { tempRoot, uniqueId } from "@nango/testkit/core";
import { streamText } from "ai";
import { describe, expect, it } from "vitest";

describe("@nango/testkit L1 pilot", () => {
  it("provides isolated tempRoot and uniqueId", () => {
    const root = tempRoot("pilot");
    expect(existsSync(root.dataDir)).toBe(true);
    expect(existsSync(root.spaceDir)).toBe(true);
    expect(uniqueId("agent")).not.toBe(uniqueId("agent"));
  });

  it("streams scripted text, reasoning, and fails loudly when exhausted", async () => {
    const llm = scriptedModel([turn.text("hello pilot", { reasoning: "thinking" })]);

    const res = streamText({ model: llm.model, prompt: "hi" });
    expect(await res.text).toBe("hello pilot");
    expect(llm.calls).toHaveLength(1);

    let capturedError: unknown;
    const extra = streamText({
      model: llm.model,
      prompt: "extra",
      onError: ({ error }) => {
        capturedError = error;
      },
    });
    await expect(extra.text).rejects.toThrow();
    expect(String(capturedError)).toMatch(/scriptedModel exhausted/);
  });
});
