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
  });
  return client(modelId);
}
