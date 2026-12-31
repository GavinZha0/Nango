export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const FAKE_MCP_TOOLS = [
  {
    name: "echo",
    description: "Echo a message back to the caller.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "add",
    description: "Add two numbers.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  {
    name: "fails",
    description: "Always returns an MCP tool error.",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string" } },
    },
  },
];

export function handleMcpJsonRpc(req: JsonRpcRequest): JsonRpcResponse | null {
  // Notifications have no id and expect no response.
  if (req.id === undefined) return null;

  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id: req.id ?? null, result });
  const fail = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: "2.0",
    id: req.id ?? null,
    error: { code, message },
  });

  switch (req.method) {
    case "initialize":
      return ok({
        protocolVersion:
          typeof req.params?.protocolVersion === "string"
            ? req.params.protocolVersion
            : "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "nango-fake-mcp", version: "1.0.0" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: FAKE_MCP_TOOLS });
    case "tools/call": {
      const name = typeof req.params?.name === "string" ? req.params.name : "";
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      if (name === "echo") {
        return ok({ content: [{ type: "text", text: `mcp-echo:${String(args.message ?? "")}` }] });
      }
      if (name === "add") {
        const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
        return ok({ content: [{ type: "text", text: String(sum) }] });
      }
      if (name === "fails") {
        return ok({
          isError: true,
          content: [{ type: "text", text: String(args.reason ?? "Simulated MCP failure") }],
        });
      }
      return fail(-32602, `Unknown tool: ${name}`);
    }
    default:
      return fail(-32601, `Method not found: ${req.method}`);
  }
}
