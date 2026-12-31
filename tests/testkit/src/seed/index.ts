import {
  AgentDefinitionSchema,
  CreateCredentialRequestSchema,
  type AgentDefinition,
  type CreateCredentialRequest,
} from "@nango/shared";

export function agentDef(
  overrides: Partial<AgentDefinition> & { id?: string; name?: string } = {},
): AgentDefinition {
  const id = overrides.id ?? "supervisor";
  return AgentDefinitionSchema.parse({
    id,
    name: overrides.name ?? (id === "supervisor" ? "Supervisor" : id),
    role: overrides.role ?? (id === "supervisor" ? "supervisor" : "specialist"),
    strategy: overrides.strategy ?? "react",
    credentialId: overrides.credentialId ?? "test-llm",
    model: overrides.model ?? "fake-model",
    systemPrompt: overrides.systemPrompt ?? "You are a concise test assistant.",
    sourcePath: overrides.sourcePath ?? `agents/${id}.md`,
    ...overrides,
  });
}

export function llmCredential(opts: {
  name?: string;
  baseUrl: string;
  apiKey?: string;
  provider?: string;
  ownerUserId?: string;
}): CreateCredentialRequest {
  return CreateCredentialRequestSchema.parse({
    name: opts.name ?? "test-llm",
    serviceType: "llm",
    authType: "api_key",
    provider: opts.provider ?? "openai",
    payload: { key: opts.apiKey ?? "sk-testkit-fake-key-123456" },
    metadata: {
      apiProtocol: "openai-compatible",
      baseUrl: opts.baseUrl,
      ...(opts.ownerUserId ? { ownerUserId: opts.ownerUserId } : {}),
    },
  });
}
