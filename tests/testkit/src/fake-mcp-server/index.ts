import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./protocol.js";

export interface RecordedMcpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface FakeMcpHttpServer {
  readonly port: number;
  readonly url: string;
  readonly requests: RecordedMcpRequest[];
  close(): Promise<void>;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : null;
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(body));
}

export function fakeMcpStdioCommand(): { command: string; args: string[] } {
  const stdioEntry = fileURLToPath(new URL("./stdio.ts", import.meta.url));
  return { command: process.execPath, args: ["--import", "tsx/esm", stdioEntry] };
}

export async function startFakeMcpHttp(opts: { port?: number } = {}): Promise<FakeMcpHttpServer> {
  const requests: RecordedMcpRequest[] = [];
  const sessionId = "fake-mcp-session-1";

  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    if (method === "GET" && url === "/health") {
      writeJson(res, 200, { ok: true });
      return;
    }

    if (url.startsWith("/mcp")) {
      if (method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "POST") {
        const body = await readJson(req);
        requests.push({ method, url, headers: { ...req.headers }, body });

        if (Array.isArray(body)) {
          const responses = body
            .map((item) => handleMcpJsonRpc(item as JsonRpcRequest))
            .filter((r) => r !== null);
          if (responses.length === 0) {
            res.writeHead(202, { "mcp-session-id": sessionId });
            res.end();
            return;
          }
          writeJson(res, 200, responses, { "mcp-session-id": sessionId });
          return;
        }

        const response = handleMcpJsonRpc(body as JsonRpcRequest);
        if (!response) {
          res.writeHead(202, { "mcp-session-id": sessionId });
          res.end();
          return;
        }
        writeJson(res, 200, response, { "mcp-session-id": sessionId });
        return;
      }
    }

    writeJson(res, 404, { error: `Unhandled fake MCP route: ${method} ${url}` });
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

  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    close,
  };
}
