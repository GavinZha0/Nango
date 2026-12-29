// Real LLM resolver backed by CredentialVault (every agent explicitly specifies credential + model).
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { NangoError, type AgentDefinition } from "@nango/shared";
import type { LanguageModel } from "ai";
import type { CredentialVault } from "../credentials/vault.js";

export const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  xai: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  kimi: "https://api.moonshot.cn/v1",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  ollama: "http://127.0.0.1:11434/v1",
  vllm: "http://127.0.0.1:8000/v1",
  "lm-studio": "http://127.0.0.1:1234/v1",
  "llama-cpp": "http://127.0.0.1:8080/v1",
};

// QUIRK: @ai-sdk/openai-compatible always serializes assistant reasoning parts as
// `reasoning_content`, which strict OpenAI-compatible APIs (Groq, OpenAI, Gemini) reject with 400.
const STRIP_REASONING_CONTENT_PROVIDERS = new Set(["groq", "openai", "gemini"]);
const STRIP_REASONING_CONTENT_HOSTS = new Set([
  "api.groq.com",
  "api.openai.com",
  "generativelanguage.googleapis.com",
]);

function shouldStripReasoningContent(providerName: string, baseURL: string): boolean {
  if (STRIP_REASONING_CONTENT_PROVIDERS.has(providerName.toLowerCase())) return true;
  try {
    return STRIP_REASONING_CONTENT_HOSTS.has(new URL(baseURL).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function createStripReasoningFetch(): typeof globalThis.fetch {
  return (input, init) => {
    if (typeof init?.body === "string") {
      try {
        const parsed = JSON.parse(init.body) as { messages?: Array<Record<string, unknown>> };
        if (Array.isArray(parsed.messages)) {
          let changed = false;
          for (const msg of parsed.messages) {
            if (msg && msg.role === "assistant" && "reasoning_content" in msg) {
              delete msg.reasoning_content;
              changed = true;
            }
          }
          if (changed) {
            return globalThis.fetch(input, { ...init, body: JSON.stringify(parsed) });
          }
        }
      } catch {
        // Non-JSON body; forward unchanged.
      }
    }
    return globalThis.fetch(input, init);
  };
}

export function resolveContextWindowTokens(opts: {
  agent?: AgentDefinition;
  vault: CredentialVault;
  userId?: string;
}): number | undefined {
  if (opts.agent?.contextWindowTokens && opts.agent.contextWindowTokens > 0) {
    return opts.agent.contextWindowTokens;
  }
  const credRef = opts.agent?.credentialId?.trim();
  if (!credRef) return undefined;
  const resolved = opts.vault.resolveSecret(credRef, {
    allowedServiceTypes: ["llm"],
    userId: opts.userId,
  });
  const raw = resolved?.record.metadata.contextWindowTokens;
  return raw && raw > 0 ? raw : undefined;
}

export function resolveLanguageModel(opts: {
  agent?: AgentDefinition;
  vault: CredentialVault;
  userId?: string;
}): LanguageModel {
  if (!opts.agent) {
    throw new NangoError("NOT_FOUND", "Agent not found or not configured.");
  }
  const credRef = opts.agent.credentialId?.trim();
  const modelId = opts.agent.model?.trim();
  if (!credRef || !modelId) {
    throw new NangoError(
      "INVALID_STATE",
      `Agent '${opts.agent.id}' has no LLM credential or model configured.`,
    );
  }
  const resolved = opts.vault.resolveSecret(credRef, {
    allowedServiceTypes: ["llm"],
    userId: opts.userId,
  });
  if (!resolved) {
    throw new NangoError(
      "NOT_FOUND",
      `LLM credential '${credRef}' not found for agent '${opts.agent.id}'.`,
    );
  }

  const providerName = opts.agent.provider || resolved.record.provider;
  const baseURL =
    resolved.record.metadata.baseUrl || DEFAULT_PROVIDER_BASE_URLS[providerName.toLowerCase()];

  if (!baseURL) {
    throw new NangoError(
      "INVALID_STATE",
      `No base URL configured for LLM provider '${providerName}'.`,
    );
  }

  const apiProtocol = resolved.record.metadata.apiProtocol;
  const isAnthropic =
    apiProtocol === "anthropic" || (!apiProtocol && providerName.toLowerCase() === "anthropic");
  if (isAnthropic) {
    const client = createAnthropic({
      apiKey: resolved.secret || "none",
      baseURL,
    });
    return client(modelId);
  }

  const client = createOpenAICompatible({
    name: providerName,
    apiKey: resolved.secret || "none",
    baseURL,
    ...(shouldStripReasoningContent(providerName, baseURL)
      ? { fetch: createStripReasoningFetch() }
      : {}),
  });
  return client(modelId);
}

export interface FormattedLlmError {
  code: string;
  title: string;
  message: string;
  hint?: string;
  statusCode?: number;
  retryable: boolean;
  details?: string;
}

export function formatLlmError(err: unknown): FormattedLlmError {
  const root =
    err &&
    typeof err === "object" &&
    "lastError" in err &&
    (err as { lastError?: unknown }).lastError
      ? (err as { lastError: unknown }).lastError
      : err;
  const obj = (root && typeof root === "object" ? root : {}) as {
    name?: string;
    message?: string;
    code?: string;
    statusCode?: number;
    url?: string;
    responseBody?: string;
    isRetryable?: boolean;
    requestBodyValues?: { model?: string };
    data?: { error?: { message?: string; code?: string | number; type?: string } };
  };

  const statusCode = typeof obj.statusCode === "number" ? obj.statusCode : undefined;
  const apiMsg = obj.data?.error?.message;
  const rawMsg =
    (typeof apiMsg === "string" && apiMsg.trim()) ||
    (root instanceof Error ? root.message : String(root ?? "Unknown error"));
  const lower = rawMsg.toLowerCase();

  let code = typeof obj.code === "string" ? obj.code : "LLM_ERROR";
  let title = "Model Error";
  let hint: string | undefined;
  let retryable = Boolean(obj.isRetryable);

  if (obj.code === "tool_use_failed" || lower.includes("tool call validation failed")) {
    code = "TOOL_USE_FAILED";
    title = "Tool Call Error";
    hint = "The model generated an invalid tool call. Click Retry to regenerate.";
    retryable = true;
  } else if (statusCode === 401 || statusCode === 403) {
    code = "AUTH_ERROR";
    title = "Authentication Error";
    hint = "Check your LLM API key and permissions in Credentials.";
    retryable = false;
  } else if (statusCode === 429 || lower.includes("rate limit") || lower.includes("quota")) {
    code = "RATE_LIMIT";
    title = "Rate Limit / Quota Exceeded";
    hint = "Wait a moment, add credits, or switch to another model or provider.";
    retryable = true;
  } else if (
    statusCode === 400 &&
    (lower.includes("content must be a string") ||
      lower.includes("does not support image") ||
      lower.includes("image_url") ||
      lower.includes("multimodal") ||
      lower.includes("vision"))
  ) {
    code = "UNSUPPORTED_MODALITY";
    title = "Unsupported Model Input";
    hint =
      "This model does not support image attachments. Switch to a vision-capable model (e.g. Llama 4 Scout/Maverick, GPT-4o, Gemini, Claude).";
    retryable = false;
  } else if (
    (statusCode === 400 || statusCode === 413) &&
    (lower.includes("context length") ||
      lower.includes("maximum context") ||
      lower.includes("too many tokens") ||
      lower.includes("token limit"))
  ) {
    code = "CONTEXT_TOO_LONG";
    title = "Context Length Exceeded";
    hint = "Start a new chat or switch to a model with a larger context window.";
    retryable = false;
  } else if (statusCode === 400 || statusCode === 422) {
    code = "INVALID_REQUEST";
    title = "Model Request Rejected";
    hint = "Check the selected model configuration or message input.";
    retryable = false;
  } else if (statusCode !== undefined && statusCode >= 500) {
    code = "PROVIDER_UNAVAILABLE";
    title = "Provider Service Error";
    hint = "The model provider returned a server error. Retry shortly or switch providers.";
    retryable = true;
  } else if (
    lower.includes("fetch failed") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("etimedout") ||
    lower.includes("timed out") ||
    lower.includes("request timeout")
  ) {
    code = "NETWORK_ERROR";
    title = "Connection Error";
    hint = "Could not reach the model endpoint. Check network connectivity and base URL.";
    retryable = true;
  }

  let details: string | undefined;
  if (obj.responseBody?.trim()) {
    const raw = obj.responseBody.trim();
    try {
      details = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      details = raw;
    }
    if (details.length > 2000) details = `${details.slice(0, 2000)}…`;
  } else if (rawMsg) {
    details = rawMsg;
  }

  return {
    code,
    title,
    message: rawMsg,
    ...(hint ? { hint } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    retryable,
    ...(details ? { details } : {}),
  };
}
