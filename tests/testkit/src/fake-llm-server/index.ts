import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

export type FakeLlmTurn =
  | { kind: "text"; text: string; delayMs?: number }
  | { kind: "toolCall"; toolName: string; args: Record<string, unknown>; toolCallId?: string }
  | { kind: "error"; status: number; message?: string };

export const fakeTurn = {
  text(text: string, opts?: { delayMs?: number }): FakeLlmTurn {
    return { kind: "text", text, delayMs: opts?.delayMs };
  },
  toolCall(
    toolName: string,
    args: Record<string, unknown>,
    opts?: { toolCallId?: string },
  ): FakeLlmTurn {
    return { kind: "toolCall", toolName, args, toolCallId: opts?.toolCallId };
  },
  error(status: number, message?: string): FakeLlmTurn {
    return { kind: "error", status, message };
  },
};

export interface RecordedLlmRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: ChatCompletionRequest;
}

export interface ChatCompletionMessage {
  role?: string;
  content?: unknown;
  tool_call_id?: string;
}

export interface ChatCompletionRequest {
  model?: string;
  stream?: boolean;
  messages?: ChatCompletionMessage[];
  tools?: unknown[];
  [key: string]: unknown;
}

export interface FakeLlmServer {
  readonly port: number;
  readonly origin: string;
  readonly baseUrl: string;
  readonly requests: RecordedLlmRequest[];
  enqueue(...turns: FakeLlmTurn[]): void;
  reset(): void;
  close(): Promise<void>;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
      .join("");
  }
  return "";
}

function resolveDirective(messages: ChatCompletionMessage[]): FakeLlmTurn {
  const last = messages.at(-1);
  if (last?.role === "tool") {
    return { kind: "text", text: "done" };
  }

  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const userText = extractText(lastUser?.content).trim();

  const toolMatch = userText.match(/\[\[tool:([^\s\]]+)(?:\s+([\s\S]*?))?\]\]/);
  if (toolMatch?.[1]) {
    let args: Record<string, unknown> = {};
    if (toolMatch[2]) {
      try {
        args = JSON.parse(toolMatch[2]) as Record<string, unknown>;
      } catch {
        args = { raw: toolMatch[2] };
      }
    }
    return { kind: "toolCall", toolName: toolMatch[1], args };
  }

  const errorMatch = userText.match(/\[\[error:(\d{3})\]\]/);
  if (errorMatch?.[1]) {
    const status = Number(errorMatch[1]);
    return { kind: "error", status, message: `Simulated fake LLM error (${status})` };
  }

  if (userText.includes("[[slow]]")) {
    return { kind: "text", text: `Slow echo: ${userText}`, delayMs: 80 };
  }

  return { kind: "text", text: `Echo: ${userText}` };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function sendCompletion(
  res: ServerResponse,
  turn: FakeLlmTurn,
  model: string,
  stream: boolean,
  seq: number,
): Promise<void> {
  if (turn.kind === "error") {
    writeJson(res, turn.status, {
      error: { message: turn.message ?? `HTTP ${turn.status}`, type: "fake_error" },
    });
    return;
  }

  const id = `chatcmpl-fake-${seq}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

  if (!stream) {
    if (turn.kind === "toolCall") {
      writeJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: turn.toolCallId ?? `call_${seq}`,
                  type: "function",
                  function: { name: turn.toolName, arguments: JSON.stringify(turn.args) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage,
      });
      return;
    }

    writeJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: turn.text },
          finish_reason: "stop",
        },
      ],
      usage,
    });
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const emit = (payload: unknown) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  if (turn.kind === "toolCall") {
    const callId = turn.toolCallId ?? `call_${seq}`;
    emit({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name: turn.toolName, arguments: JSON.stringify(turn.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    emit({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage,
    });
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const pieces =
    turn.delayMs && turn.delayMs > 0 ? (turn.text.match(/.{1,6}/g) ?? [turn.text]) : [turn.text];

  for (let i = 0; i < pieces.length; i += 1) {
    if (turn.delayMs && turn.delayMs > 0 && i > 0) {
      await new Promise((r) => setTimeout(r, turn.delayMs));
    }
    if (res.destroyed) return;
    emit({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: i === 0 ? { role: "assistant", content: pieces[i] } : { content: pieces[i] },
          finish_reason: null,
        },
      ],
    });
  }

  if (!res.destroyed) {
    emit({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    });
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

export async function startFakeLlm(opts: { port?: number } = {}): Promise<FakeLlmServer> {
  const queue: FakeLlmTurn[] = [];
  const requests: RecordedLlmRequest[] = [];
  let seq = 0;

  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    if (method === "GET" && url === "/health") {
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && url === "/v1/models") {
      writeJson(res, 200, {
        object: "list",
        data: [{ id: "fake-model", object: "model", owned_by: "nango-testkit" }],
      });
      return;
    }

    if (method === "POST" && url === "/__enqueue") {
      const body = (await readJsonBody(req)) as { turns?: FakeLlmTurn[] };
      if (Array.isArray(body.turns)) queue.push(...body.turns);
      writeJson(res, 200, { ok: true, queued: queue.length });
      return;
    }

    if (method === "GET" && url === "/__requests") {
      writeJson(res, 200, { requests });
      return;
    }

    if (method === "POST" && url === "/__reset") {
      queue.length = 0;
      requests.length = 0;
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && url.startsWith("/v1/chat/completions")) {
      const body = (await readJsonBody(req)) as ChatCompletionRequest;
      requests.push({ method, url, headers: { ...req.headers }, body });
      seq += 1;
      const turn = queue.shift() ?? resolveDirective(body.messages ?? []);
      await sendCompletion(res, turn, body.model ?? "fake-model", body.stream !== false, seq);
      return;
    }

    writeJson(res, 404, { error: { message: `Unhandled fake LLM route: ${method} ${url}` } });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    server.closeAllConnections?.();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };

  try {
    onTestFinished(close);
  } catch {
    // Outside a Vitest test context; caller handles close().
  }

  const origin = `http://127.0.0.1:${port}`;
  return {
    port,
    origin,
    baseUrl: `${origin}/v1`,
    requests,
    enqueue(...turns) {
      queue.push(...turns);
    },
    reset() {
      queue.length = 0;
      requests.length = 0;
    },
    close,
  };
}
