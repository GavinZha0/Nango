// Real LLM resolver backed by CredentialVault + ConfigStore (zero env vars).
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { AgentDefinition } from "@nango/shared";
import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { ConfigStore } from "../config/store.js";
import type { CredentialVault } from "../credentials/vault.js";

const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = {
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

export function createLocalEchoModel(): LanguageModel {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const last = [...prompt].reverse().find((m) => m.role === "user");
      const content = last?.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((p) =>
                  typeof p === "object" && p && "text" in p
                    ? String((p as { text: unknown }).text)
                    : "",
                )
                .join("")
            : JSON.stringify(content ?? "");
      const reply = `[Local Echo Mode — add an LLM credential & default model to use a real LLM]\n\nReceived: ${text}`;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start" as const, id: "t1" },
            { type: "text-delta" as const, id: "t1", delta: reply },
            { type: "text-end" as const, id: "t1" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 12, text: 12, reasoning: 0 },
              },
            },
          ],
        }),
      };
    },
  });
}

export function resolveLanguageModel(opts: {
  agent?: AgentDefinition;
  config: ConfigStore;
  vault: CredentialVault;
}): LanguageModel {
  const credRef = opts.agent?.credentialId || opts.config.get("agent.default_credential_id");
  const resolved = credRef ? opts.vault.resolveSecret(credRef) : null;
  if (!resolved) {
    return createLocalEchoModel();
  }

  const providerName = opts.agent?.provider || resolved.record.provider;
  const modelId =
    opts.agent?.model ||
    resolved.record.metadata.defaultModel ||
    opts.config.get("agent.default_model");
  const baseURL =
    resolved.record.metadata.baseUrl || DEFAULT_PROVIDER_BASE_URLS[providerName.toLowerCase()];

  if (!modelId || !baseURL) {
    return createLocalEchoModel();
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

// Fast / decision model resolver (routing, compaction, titles, evaluation, background secretary).
// Falls back cleanly to the default model when agent.fast_* is unset.
export function resolveFastModel(opts: {
  config: ConfigStore;
  vault: CredentialVault;
}): LanguageModel {
  const fastCredRef =
    opts.config.get("agent.fast_credential_id") || opts.config.get("agent.default_credential_id");
  const fastModelId = opts.config.get("agent.fast_model") || opts.config.get("agent.default_model");
  if (!fastCredRef) return createLocalEchoModel();
  return resolveLanguageModel({
    agent: {
      id: "_fast",
      name: "Fast Decision Model",
      credentialId: fastCredRef,
      model: fastModelId || undefined,
      strategy: "react",
      allowWrites: false,
      approvalMode: "auto",
      mcpServers: [],
      skills: [],
      systemPrompt: "",
      sourcePath: "",
    },
    config: opts.config,
    vault: opts.vault,
  });
}
