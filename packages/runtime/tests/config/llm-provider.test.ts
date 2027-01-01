import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentDefinitionSchema, type AgentDefinition } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  CredentialVault,
  formatLlmError,
  resolveContextWindowTokens,
  resolveLanguageModel,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-llm-prov-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return AgentDefinitionSchema.parse({
    id: "analyst",
    name: "Analyst",
    credentialId: "openai-main",
    model: "gpt-4o-mini",
    systemPrompt: "Be helpful.",
    sourcePath: "agents/analyst.md",
    ...overrides,
  });
}

describe("LLM provider resolution and error formatting", () => {
  it("resolves OpenAI-compatible and Anthropic models, respects contextWindow precedence, and fails cleanly when misconfigured", () => {
    const vault = new CredentialVault(makeTemp());
    vault.create({
      name: "openai-main",
      serviceType: "llm",
      authType: "api_key",
      provider: "openai",
      payload: { apiKey: "sk-openai-test" },
      metadata: { contextWindowTokens: 128_000 },
    });
    vault.create({
      name: "claude-main",
      serviceType: "llm",
      authType: "api_key",
      provider: "anthropic",
      payload: { apiKey: "sk-ant-test" },
      metadata: { apiProtocol: "anthropic" },
    });
    vault.create({
      name: "custom-no-url",
      serviceType: "llm",
      authType: "api_key",
      provider: "unknown-vendor",
      payload: { apiKey: "sk-x" },
    });

    const openaiModel = resolveLanguageModel({ agent: makeAgent(), vault }) as {
      provider?: string;
      modelId?: string;
    };
    expect(openaiModel.modelId).toBe("gpt-4o-mini");
    expect(openaiModel.provider).toContain("openai");

    const anthropicModel = resolveLanguageModel({
      agent: makeAgent({ credentialId: "claude-main", model: "claude-sonnet-4-5" }),
      vault,
    }) as { provider?: string; modelId?: string };
    expect(anthropicModel.modelId).toBe("claude-sonnet-4-5");
    expect(anthropicModel.provider).toContain("anthropic");

    // Context window prefers agent override, falling back to credential metadata.
    expect(resolveContextWindowTokens({ agent: makeAgent(), vault })).toBe(128_000);
    expect(
      resolveContextWindowTokens({
        agent: makeAgent({ contextWindowTokens: 64_000 }),
        vault,
      }),
    ).toBe(64_000);

    // Misconfigurations throw explicit NangoErrors.
    expect(() => resolveLanguageModel({ agent: undefined, vault })).toThrow(/not found/i);
    expect(() => resolveLanguageModel({ agent: { ...makeAgent(), model: "" }, vault })).toThrow(
      /no LLM credential or model/i,
    );
    expect(() =>
      resolveLanguageModel({ agent: makeAgent({ credentialId: "missing" }), vault }),
    ).toThrow(/not found/i);
    expect(() =>
      resolveLanguageModel({ agent: makeAgent({ credentialId: "custom-no-url" }), vault }),
    ).toThrow(/No base URL/i);
  });

  it("classifies upstream LLM errors into structured user-facing diagnostics", () => {
    const authErr = formatLlmError({ statusCode: 401, message: "Invalid API key" });
    expect(authErr.code).toBe("AUTH_ERROR");
    expect(authErr.retryable).toBe(false);

    const rateErr = formatLlmError({ statusCode: 429, message: "Rate limit exceeded" });
    expect(rateErr.code).toBe("RATE_LIMIT");
    expect(rateErr.retryable).toBe(true);

    const toolErr = formatLlmError({
      statusCode: 400,
      data: { error: { message: "Tool call validation failed for parameter x" } },
    });
    expect(toolErr.code).toBe("TOOL_USE_FAILED");
    expect(toolErr.retryable).toBe(true);

    const multimodalErr = formatLlmError(
      Object.assign(new Error("Model does not support image_url parts"), { statusCode: 400 }),
    );
    expect(multimodalErr.retryable).toBe(false);
    expect(multimodalErr.message).toContain("image_url");
  });
});
