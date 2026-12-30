import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { E2E_USER_NAME } from "../constants";

function startMockOpenAiServer() {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
    const userText =
      typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content
              .map((p) => (p && typeof p === "object" && "text" in p ? String(p.text) : ""))
              .join("")
          : "";
    const reply = `Received: ${userText}`;

    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    const chunk1 = {
      id: "chatcmpl-e2e",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-e2e",
      choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
    };
    const chunk2 = {
      id: "chatcmpl-e2e",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-e2e",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
    res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });

  return new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test.describe("workbench chat", () => {
  test("streams response over WebSocket and updates task board", async ({ page }) => {
    const mockLlm = await startMockOpenAiServer();
    const credName = `e2e-mock-llm-${Date.now()}`;
    let createdCredId: string | null = null;
    try {
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Welcome to Nango" })).toBeVisible();
      await expect(page.getByText(E2E_USER_NAME)).toBeVisible();

      const credRes = await page.request.post("/api/credentials", {
        data: {
          name: credName,
          serviceType: "llm",
          authType: "api_key",
          provider: "openai",
          payload: { apiKey: "sk-e2e-mock-123456" },
          metadata: { apiProtocol: "openai-compatible", baseUrl: mockLlm.baseUrl },
        },
      });
      expect(credRes.ok()).toBe(true);
      const credBody = (await credRes.json()) as { item?: { id?: string } };
      createdCredId = credBody.item?.id ?? null;

      const agentRes = await page.request.put("/api/workspace/agents/supervisor", {
        data: {
          name: "Supervisor",
          role: "supervisor",
          strategy: "react",
          credentialId: credName,
          model: "mock-e2e",
          systemPrompt: "Echo user requests concisely.",
        },
      });
      expect(agentRes.ok()).toBe(true);

      await page.reload();
      const chatInput = page.getByPlaceholder(/^Message /);
      await expect(chatInput).toBeEnabled();
      await chatInput.fill("Hello from modular E2E");
      await page.getByRole("button", { name: "Send" }).click();

      await expect(page.getByText(/Received: Hello from modular E2E/)).toBeVisible();
      await expect(page.getByRole("button", { name: /Hello from modular E2E/ })).toBeVisible();
    } finally {
      if (createdCredId) {
        await page.request.delete(`/api/credentials/${createdCredId}`).catch(() => {});
      }
      await mockLlm.close();
    }
  });
});
