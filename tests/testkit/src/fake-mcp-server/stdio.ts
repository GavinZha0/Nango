import { createInterface } from "node:readline";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./protocol.js";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed) as JsonRpcRequest;
    const res = handleMcpJsonRpc(req);
    if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
      })}\n`,
    );
  }
});
