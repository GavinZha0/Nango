// Direct OpenAPI 3.0/3.1 ingestion into ToolDefinitions (zero proxy subprocess, SSRF-guarded).
import { readFileSync } from "node:fs";
import {
  NangoError,
  toolError,
  type McpServerConfig,
  type ToolDefinition,
  type ToolRiskLevel,
} from "@nango/shared";
import { assertSafeOutboundUrl, createSafeFetch } from "@nango/kernel";
import { matchesToolFilter } from "./tool-filter.js";

export interface ResolvedHttpAuth {
  headers: Record<string, string>;
  queryParams: Record<string, string>;
}

interface OpenApiParam {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
}

interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: OpenApiParam[];
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: Record<string, unknown> }>;
  };
}

interface OpenApiSpec {
  servers?: Array<{ url: string }>;
  paths?: Record<string, Record<string, OpenApiOperation>>;
}

export interface CompiledOpenApiTool {
  def: ToolDefinition;
  rawName: string;
  method: string;
  pathTemplate: string;
  baseUrl: string;
  params: OpenApiParam[];
  hasBody: boolean;
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

export function classifyHttpMethodRisk(method: string): {
  isWrite: boolean;
  riskLevel: ToolRiskLevel;
} {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") {
    return { isWrite: false, riskLevel: "low" };
  }
  if (m === "DELETE") {
    return { isWrite: true, riskLevel: "high" };
  }
  return { isWrite: true, riskLevel: "low" };
}

function makeOperationName(method: string, pathTemplate: string, opId?: string): string {
  if (opId) return opId.replace(/[^a-zA-Z0-9_]/g, "_");
  const slug = pathTemplate
    .replace(/\{([^}]+)\}/g, "by_$1")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return `${method.toLowerCase()}_${slug || "root"}`;
}

export async function loadOpenApiTools(
  server: McpServerConfig,
  prefix: string,
  namespaceFn: (prefix: string, rawName: string) => string,
  fetchImpl?: typeof fetch,
): Promise<CompiledOpenApiTool[]> {
  const safeFetchImpl = createSafeFetch(fetchImpl ? { fetchImpl } : undefined);
  let rawText: string;
  if (server.specPath) {
    rawText = readFileSync(server.specPath, "utf8");
  } else if (server.specUrl) {
    assertSafeOutboundUrl(server.specUrl);
    const res = await safeFetchImpl(server.specUrl, { headers: { accept: "application/json" } });
    if (!res.ok) {
      throw new NangoError(
        "UPSTREAM_ERROR",
        `Failed to fetch OpenAPI spec for '${server.id}' (${res.status})`,
      );
    }
    rawText = await res.text();
  } else {
    throw new NangoError(
      "INVALID_STATE",
      `OpenAPI server '${server.id}' requires specUrl or specPath`,
    );
  }

  const spec = JSON.parse(rawText) as OpenApiSpec;
  const rawBase = server.baseUrl ?? server.url ?? spec.servers?.[0]?.url ?? "";
  let baseUrl = rawBase.replace(/\/+$/, "");
  if (baseUrl && !/^https?:\/\//i.test(baseUrl) && server.specUrl) {
    baseUrl = new URL(baseUrl, server.specUrl).toString().replace(/\/+$/, "");
  } else if (!baseUrl && server.specUrl) {
    baseUrl = new URL(server.specUrl).origin;
  }
  if (!baseUrl) {
    throw new NangoError("INVALID_STATE", `OpenAPI server '${server.id}' missing baseUrl`);
  }
  assertSafeOutboundUrl(baseUrl);

  const compiled: CompiledOpenApiTool[] = [];

  for (const [pathTemplate, pathItem] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(pathItem ?? {})) {
      const mLower = method.toLowerCase();
      if (!HTTP_METHODS.has(mLower) || !op || typeof op !== "object") continue;

      const rawName = makeOperationName(mLower, pathTemplate, op.operationId);
      const risk = classifyHttpMethodRisk(mLower);
      if (
        !matchesToolFilter(
          { rawName, path: pathTemplate, method: mLower.toUpperCase(), isWrite: risk.isWrite },
          server.toolFilter,
        )
      ) {
        continue;
      }

      const namespaced = namespaceFn(prefix, rawName);

      const params = (op.parameters ?? []).filter(
        (p) => p && (p.in === "path" || p.in === "query" || p.in === "header"),
      );
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const p of params) {
        properties[p.name] = {
          ...(p.schema ?? { type: "string" }),
          ...(p.description ? { description: p.description } : {}),
        };
        if (p.required || p.in === "path") required.push(p.name);
      }
      const bodySchema = op.requestBody?.content?.["application/json"]?.schema;
      const hasBody = Boolean(op.requestBody);
      if (hasBody) {
        properties["body"] = bodySchema ?? { type: "object", description: "JSON request body" };
        if (op.requestBody?.required) required.push("body");
      }

      compiled.push({
        rawName,
        method: mLower.toUpperCase(),
        pathTemplate,
        baseUrl,
        params,
        hasBody,
        def: {
          name: namespaced,
          description: op.summary ?? op.description ?? `${mLower.toUpperCase()} ${pathTemplate}`,
          inputSchema: {
            type: "object",
            properties,
            ...(required.length ? { required } : {}),
          },
          isWrite: risk.isWrite,
          riskLevel: risk.riskLevel,
        },
      });
    }
  }

  return compiled;
}

export async function invokeOpenApiTool(
  tool: CompiledOpenApiTool,
  server: McpServerConfig,
  args: unknown,
  auth: ResolvedHttpAuth | null,
  signal: AbortSignal,
  timeoutMs: number,
  fetchImpl?: typeof fetch,
): Promise<unknown> {
  const safeFetchImpl = createSafeFetch(fetchImpl ? { fetchImpl } : undefined);
  const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  let path = tool.pathTemplate;
  const query = new URLSearchParams(auth?.queryParams ?? {});
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(server.headers ?? {}),
    ...(auth?.headers ?? {}),
  };

  for (const p of tool.params) {
    const val = input[p.name];
    if (val === undefined || val === null) continue;
    const str = String(val);
    if (p.in === "path") {
      path = path.replace(`{${p.name}}`, encodeURIComponent(str));
    } else if (p.in === "query") {
      query.set(p.name, str);
    } else if (p.in === "header") {
      headers[p.name] = str;
    }
  }

  const targetUrl = `${tool.baseUrl}${path}${query.size > 0 ? `?${query.toString()}` : ""}`;
  assertSafeOutboundUrl(targetUrl);

  let body: string | undefined;
  if (tool.hasBody && input.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(input.body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });

  try {
    const res = await safeFetchImpl(targetUrl, {
      method: tool.method,
      headers,
      body,
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await res.text();
    const trimmed =
      server.maxResponseChars && text.length > server.maxResponseChars
        ? `${text.slice(0, server.maxResponseChars)}... [truncated]`
        : text;

    if (!res.ok) {
      return toolError(res.status >= 500 ? "UNAVAILABLE" : "TOOL_ERROR", trimmed.slice(0, 500), {
        retryable: res.status >= 500 || res.status === 429,
        details: { httpStatus: res.status },
      });
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}
