import type { CredentialAuthType, CredentialServiceType, LlmApiProtocol } from "@nango/shared";

export interface LlmProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly accent: string;
  readonly apiProtocol: LlmApiProtocol;
  readonly defaultBaseUrl: string;
  readonly requiresKey: boolean;
  readonly suggestedModels: readonly string[];
}

export const LLM_API_PROTOCOL_LABELS: Record<LlmApiProtocol, string> = {
  "openai-compatible": "OpenAI Compatible",
  anthropic: "Anthropic Messages",
};

// 4 rows x 4 columns: Global Frontier -> Compute/Routing -> China -> Local
export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  // Row 1: Global Frontier Labs
  {
    id: "openai",
    label: "OpenAI",
    short: "OA",
    accent: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://api.openai.com/v1",
    requiresKey: true,
    suggestedModels: ["gpt-4o", "gpt-4o-mini", "o3-mini"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    short: "CL",
    accent: "bg-amber-500/15 text-amber-400 border-amber-500/30",
    apiProtocol: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    requiresKey: true,
    suggestedModels: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-3-7-sonnet-latest"],
  },
  {
    id: "gemini",
    label: "Gemini",
    short: "GM",
    accent: "bg-sky-500/15 text-sky-400 border-sky-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    requiresKey: true,
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "xai",
    label: "xAI",
    short: "xA",
    accent: "bg-neutral-500/20 text-neutral-200 border-neutral-500/40",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://api.x.ai/v1",
    requiresKey: true,
    suggestedModels: ["grok-3", "grok-3-mini"],
  },

  // Row 2: Global Compute & Routing Platforms
  {
    id: "openrouter",
    label: "OpenRouter",
    short: "OR",
    accent: "bg-purple-500/15 text-purple-400 border-purple-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    requiresKey: true,
    suggestedModels: ["openai/gpt-4o", "anthropic/claude-sonnet-4-5"],
  },
  {
    id: "groq",
    label: "Groq",
    short: "GQ",
    accent: "bg-orange-500/15 text-orange-400 border-orange-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    requiresKey: true,
    suggestedModels: ["llama-3.3-70b-versatile", "qwen-qwq-32b"],
  },
  {
    id: "together",
    label: "Together AI",
    short: "TG",
    accent: "bg-indigo-500/15 text-indigo-400 border-indigo-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://api.together.xyz/v1",
    requiresKey: true,
    suggestedModels: ["meta-llama/Llama-3.3-70B-Instruct-Turbo", "deepseek-ai/DeepSeek-R1"],
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    short: "NV",
    accent: "bg-lime-500/15 text-lime-400 border-lime-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    requiresKey: true,
    suggestedModels: ["meta/llama-3.3-70b-instruct", "deepseek-ai/deepseek-r1"],
  },

  // Row 3: China Mainstream Model Providers
  {
    id: "deepseek",
    label: "DeepSeek",
    short: "DS",
    accent: "bg-blue-500/15 text-blue-400 border-blue-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    requiresKey: true,
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "qwen",
    label: "Qwen (百炼)",
    short: "QW",
    accent: "bg-violet-500/15 text-violet-400 border-violet-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    requiresKey: true,
    suggestedModels: ["qwen-max", "qwen-plus", "qwq-plus"],
  },
  {
    id: "kimi",
    label: "Kimi",
    short: "KM",
    accent: "bg-cyan-500/15 text-cyan-400 border-cyan-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    requiresKey: true,
    suggestedModels: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
  },
  {
    id: "zhipu",
    label: "Zhipu (智谱)",
    short: "ZP",
    accent: "bg-teal-500/15 text-teal-400 border-teal-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    requiresKey: true,
    suggestedModels: ["glm-4-plus", "glm-4-air", "glm-z1-air"],
  },

  // Row 4: Local / Self-Hosted Engines
  {
    id: "ollama",
    label: "Ollama",
    short: "OL",
    accent: "bg-zinc-500/20 text-zinc-300 border-zinc-500/40",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    requiresKey: false,
    suggestedModels: ["qwen2.5:14b", "llama3.3", "deepseek-r1:14b"],
  },
  {
    id: "vllm",
    label: "vLLM",
    short: "VL",
    accent: "bg-slate-500/20 text-slate-300 border-slate-500/40",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    requiresKey: false,
    suggestedModels: [],
  },
  {
    id: "lm-studio",
    label: "LM Studio",
    short: "LM",
    accent: "bg-fuchsia-500/15 text-fuchsia-400 border-fuchsia-500/30",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    requiresKey: false,
    suggestedModels: [],
  },
  {
    id: "llama-cpp",
    label: "llama.cpp",
    short: "LC",
    accent: "bg-stone-500/20 text-stone-300 border-stone-500/40",
    apiProtocol: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:8080/v1",
    requiresKey: false,
    suggestedModels: [],
  },
];

export const SERVICE_CATEGORIES: ReadonlyArray<{
  service: CredentialServiceType;
  label: string;
}> = [
  { service: "llm", label: "LLM" },
  { service: "agent", label: "Agent" },
  { service: "mcp", label: "MCP" },
  { service: "datasource", label: "Datasource" },
  { service: "ssh", label: "SSH" },
  { service: "other", label: "Other" },
];

export function findProviderPreset(providerId: string): LlmProviderPreset | undefined {
  return LLM_PROVIDER_PRESETS.find((p) => p.id === providerId.toLowerCase());
}

export interface AgentProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly accent: string;
  readonly defaultAuthType: CredentialAuthType;
  readonly urlPlaceholder: string;
  readonly supportsAgentIds?: boolean;
}

// Row 1: Agent platforms; Row 2: Standard protocols
export const AGENT_PROVIDER_PRESETS: readonly AgentProviderPreset[] = [
  {
    id: "agno",
    label: "Agno",
    short: "AG",
    accent: "bg-orange-500/15 text-orange-400 border-orange-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "http://127.0.0.1:7777",
  },
  {
    id: "dify",
    label: "Dify",
    short: "DF",
    accent: "bg-blue-500/15 text-blue-400 border-blue-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "https://api.dify.ai/v1",
  },
  {
    id: "deepagents",
    label: "DeepAgents",
    short: "DA",
    accent: "bg-indigo-500/15 text-indigo-400 border-indigo-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "http://127.0.0.1:8000",
  },
  {
    id: "mastra",
    label: "Mastra",
    short: "MS",
    accent: "bg-purple-500/15 text-purple-400 border-purple-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "http://127.0.0.1:4111",
  },
  {
    id: "rest",
    label: "REST API",
    short: "RS",
    accent: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "https://api.example.com/v1/agent",
  },
  {
    id: "a2a",
    label: "A2A",
    short: "A2",
    accent: "bg-sky-500/15 text-sky-400 border-sky-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "http://127.0.0.1:7878/agents/{agentId}/a2a",
    supportsAgentIds: true,
  },
  {
    id: "agui",
    label: "AG-UI",
    short: "AU",
    accent: "bg-teal-500/15 text-teal-400 border-teal-500/30",
    defaultAuthType: "bearer_token",
    urlPlaceholder: "http://127.0.0.1:7878/agents/{agentId}/agui",
    supportsAgentIds: true,
  },
];

export function findAgentPreset(providerId: string): AgentProviderPreset | undefined {
  return AGENT_PROVIDER_PRESETS.find((p) => p.id === providerId.toLowerCase());
}

export const AUTH_TYPE_LABELS: Record<CredentialAuthType, string> = {
  none: "None (No Auth)",
  api_key: "API Key",
  bearer_token: "Bearer Token",
  basic_auth: "Username & Password",
  private_key: "Private Key (PEM)",
  oauth_client: "OAuth Client",
  oauth2_pkce: "OAuth 2.1 (PKCE)",
  token_server: "Token Server",
  mtls: "mTLS Client Cert",
};

export interface AuthPayloadField {
  readonly key: string;
  readonly label: string;
  readonly placeholder: string;
  readonly inputType: "text" | "password" | "textarea";
  readonly required?: boolean;
}

export const AUTH_PAYLOAD_FIELDS: Record<CredentialAuthType, readonly AuthPayloadField[]> = {
  none: [],
  api_key: [
    {
      key: "key",
      label: "API Key",
      placeholder: "Paste API key",
      inputType: "password",
      required: true,
    },
    {
      key: "headerName",
      label: "Header Name (optional)",
      placeholder: "Authorization or X-API-Key",
      inputType: "text",
    },
  ],
  bearer_token: [
    {
      key: "token",
      label: "Bearer Token",
      placeholder: "Paste bearer token",
      inputType: "password",
      required: true,
    },
  ],
  basic_auth: [
    {
      key: "username",
      label: "Username",
      placeholder: "e.g. admin",
      inputType: "text",
      required: true,
    },
    {
      key: "password",
      label: "Password",
      placeholder: "Paste password",
      inputType: "password",
      required: true,
    },
  ],
  private_key: [
    {
      key: "username",
      label: "Username",
      placeholder: "e.g. root / ubuntu",
      inputType: "text",
      required: true,
    },
    {
      key: "privateKey",
      label: "Private Key (OpenSSH / PEM)",
      placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----\n...",
      inputType: "textarea",
      required: true,
    },
    {
      key: "passphrase",
      label: "Key Passphrase (optional)",
      placeholder: "Leave blank if unencrypted",
      inputType: "password",
    },
  ],
  oauth_client: [
    {
      key: "clientId",
      label: "Client ID",
      placeholder: "OAuth client ID",
      inputType: "text",
      required: true,
    },
    {
      key: "clientSecret",
      label: "Client Secret",
      placeholder: "OAuth client secret",
      inputType: "password",
      required: true,
    },
    {
      key: "tokenUrl",
      label: "Token URL",
      placeholder: "https://auth.example.com/oauth/token",
      inputType: "text",
      required: true,
    },
  ],
  oauth2_pkce: [
    {
      key: "clientId",
      label: "Client ID",
      placeholder: "OAuth 2.1 client ID",
      inputType: "text",
      required: true,
    },
    {
      key: "tokenUrl",
      label: "Token URL",
      placeholder: "https://auth.example.com/oauth/token",
      inputType: "text",
      required: true,
    },
    {
      key: "accessToken",
      label: "Access Token",
      placeholder: "Populated by OAuth flow or paste token",
      inputType: "password",
    },
  ],
  token_server: [
    {
      key: "tokenUrl",
      label: "Token Endpoint URL",
      placeholder: "https://internal.example.com/token",
      inputType: "text",
      required: true,
    },
    {
      key: "secret",
      label: "Bootstrap Secret (optional)",
      placeholder: "Optional auth secret for token endpoint",
      inputType: "password",
    },
  ],
  mtls: [
    {
      key: "clientKeyPem",
      label: "Client Private Key (PEM)",
      placeholder: "-----BEGIN PRIVATE KEY-----\n...",
      inputType: "textarea",
      required: true,
    },
  ],
};

export const ALLOWED_AUTH_TYPES_BY_SERVICE: Record<
  CredentialServiceType,
  readonly CredentialAuthType[]
> = {
  llm: ["api_key", "none", "bearer_token"],
  mcp: ["bearer_token", "api_key", "oauth2_pkce", "oauth_client", "token_server", "mtls", "none"],
  openapi: [
    "api_key",
    "bearer_token",
    "basic_auth",
    "oauth2_pkce",
    "oauth_client",
    "token_server",
    "none",
  ],
  agent: [
    "api_key",
    "bearer_token",
    "none",
    "basic_auth",
    "oauth2_pkce",
    "oauth_client",
    "token_server",
    "private_key",
  ],
  datasource: ["basic_auth", "mtls", "none"],
  ssh: ["private_key", "basic_auth"],
  testing: ["api_key", "bearer_token", "basic_auth", "none"],
  notification: ["bearer_token", "api_key", "none"],
  voice: ["api_key", "bearer_token", "none"],
  other: [
    "api_key",
    "bearer_token",
    "basic_auth",
    "private_key",
    "oauth_client",
    "token_server",
    "none",
  ],
};

export function defaultAuthTypeForService(service: CredentialServiceType): CredentialAuthType {
  return ALLOWED_AUTH_TYPES_BY_SERVICE[service][0] ?? "api_key";
}
