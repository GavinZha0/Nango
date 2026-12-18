/**
 * Unified provider registry.
 */

import type { CredentialServiceType } from "@/lib/db/schema";

export interface ProviderEntry {
  /** Slug stored in DB credential.provider column. */
  value: string;
  /** Display label in the UI. */
  label: string;
  /** Service category — auto-fills credential.serviceType. */
  service: CredentialServiceType;
  /** Provider's public default REST base URL. Surfaced in the
   *  credential dialog as the URL input's placeholder so admins
   *  see "you can leave this blank, we'll use this". When the
   *  credential row's `restUrl` is null/empty, runtime code falls
   *  back to this provider's own DEFAULT_BASE_URL constant (the
   *  two must stay in sync — this is a UI hint, not a runtime
   *  source-of-truth). Omitted for providers with no public
   *  default (self-hosted agent platforms, SSH, MCP, data sources). */
  defaultRestUrl?: string;
  capability?: string[];
}

export const PROVIDERS: ProviderEntry[] = [
  // LLM providers
  { value: "openai",            label: "OpenAI",              service: "llm", defaultRestUrl: "https://api.openai.com/v1" },
  { value: "anthropic",         label: "Anthropic",           service: "llm", defaultRestUrl: "https://api.anthropic.com/v1" },
  { value: "google",            label: "Google AI",           service: "llm", defaultRestUrl: "https://generativelanguage.googleapis.com/v1beta" },
  { value: "groq",              label: "Groq",                service: "llm", defaultRestUrl: "https://api.groq.com/openai/v1" },
  { value: "deepseek",          label: "DeepSeek",            service: "llm", defaultRestUrl: "https://api.deepseek.com/v1" },
  { value: "xai",               label: "xAI (Grok)",          service: "llm", defaultRestUrl: "https://api.x.ai/v1" },
  { value: "openrouter",        label: "OpenRouter",          service: "llm", defaultRestUrl: "https://openrouter.ai/api/v1" },
  { value: "ollama",            label: "Ollama",              service: "llm", defaultRestUrl: "http://127.0.0.1:11434" },
  { value: "siliconflow",       label: "SiliconFlow",         service: "llm", defaultRestUrl: "https://api.siliconflow.cn/v1" },
  { value: "modelstudio",       label: "ModelStudio",         service: "llm", defaultRestUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
  { value: "modelscope",        label: "ModelScope",          service: "llm", defaultRestUrl: "https://api-inference.modelscope.cn/v1" },
  { value: "volcengine-ark",    label: "Volcengine Ark",      service: "llm", defaultRestUrl: "https://ark.cn-beijing.volces.com/api/v3" },
  { value: "litellm",           label: "LiteLLM",             service: "llm", defaultRestUrl: "http://localhost:4000/v1" },
  { value: "portkey",           label: "Portkey",             service: "llm", defaultRestUrl: "https://api.portkey.ai/v1" },

  // Agent platforms
  // Backends whose models / apps are *agents* (LLM already bound to
  // tools / KB / workflow upstream). For raw LLM endpoints use the LLM
  // category + a Built-in agent.
  { value: "agno",        label: "Agno",                   service: "agent" },
  { value: "mastra",      label: "Mastra",                 service: "agent" },
  { value: "dify",        label: "Dify",                   service: "agent" },
  { value: "a2a",         label: "A2A",                    service: "agent" },
  { value: "agui",        label: "AG-UI",                  service: "agent" },
  { value: "crewai",      label: "CrewAI",                 service: "agent" },
  { value: "deepagents",  label: "DeepAgents",  service: "agent" },

  // Search providers
  // `searxng` is a self-hosted, unauthenticated metasearch engine. The
  // shared credential form still requires a value in the API-key field;
  // use an anonymous placeholder ("none"/"empty") — the provider omits
  // the Authorization header for those. No defaultRestUrl: the right URL
  // is http://localhost:8680 on the host but http://searxng:8080 inside
  // the Docker compose network.
  //
  // The `jina` slot consumes Jina Search (`s.jina.ai`) — a
  // query-driven search API with a generous anonymous-friendly
  // free tier. The Reader endpoint (`r.jina.ai`) is intentionally
  // out of scope: it's a URL → Markdown extractor, not a search,
  // and our `web_search` abstraction is query-driven.
  { value: "searxng",   label: "SearXNG",      service: "search" },
  { value: "jina",      label: "Jina",         service: "search", defaultRestUrl: "https://s.jina.ai" },
  { value: "exa",       label: "Exa",          service: "search", defaultRestUrl: "https://api.exa.ai" },
  { value: "tavily",    label: "Tavily",       service: "search", defaultRestUrl: "https://api.tavily.com" },
  { value: "brave",     label: "Brave Search", service: "search", defaultRestUrl: "https://api.search.brave.com" },

  // Observability providers
  // QUIRK: exactly one enabled `langfuse` credential is consumed at a
  // time. Nango forwards only the traces backend-side Langfuse cannot
  // see (Built-in agents, frontend tools, proxy errors).
  { value: "langfuse",  label: "Langfuse",     service: "observability" },

  // Integration providers (MCP, SSH, …)
  // Agent-callable external systems whose tool surface differs per provider.
  // See docs/ssh.md
  { value: "mcp",           label: "MCP Server",    service: "integration" },
  { value: "ssh",           label: "SSH Server",    service: "integration" },
  { value: "dify-sandbox",  label: "Dify Sandbox",  service: "integration", defaultRestUrl: "http://dify-sandbox:8194" },
  { value: "duckdb-server", label: "DuckDB Server (Experimental)", service: "integration", defaultRestUrl: "127.0.0.1:9494" },
  { value: "testing",       label: "Testing",       service: "integration" },

  // Data sources
  // Specific implementation per credential row; the data-source adapter
  // declares the category ("database" / "object-storage" / "http") in code.
  { value: "postgres",  label: "PostgreSQL",   service: "datasource" },
  { value: "mysql",     label: "MySQL",        service: "datasource" },
  { value: "mariadb",   label: "MariaDB",      service: "datasource" },
  { value: "vertica",   label: "Vertica",      service: "datasource" },

  // Calendar sources
  // ICS subscriptions and calendar API integrations. `restUrl` carries
  // the ICS subscription URL; encrypted payload is typically empty
  // (auth token is embedded in the URL) or carries an API key.
  { value: "ics",              label: "ICS",       service: "calendar" },
  { value: "google",  label: "Google",    service: "calendar" },
  { value: "outlook",          label: "Outlook",   service: "calendar" },

  { value: "openai",                label: "OpenAI",         service: "voice", capability: ["stt", "tts"] },
  { value: "edge-tts",              label: "Edge TTS",       service: "voice", capability: ["tts"], defaultRestUrl: "http://localhost:5050/v1" },
  { value: "kokoro",                label: "Kokoro",         service: "voice", capability: ["tts"], defaultRestUrl: "http://localhost:8880/v1" },
  { value: "funasr",                label: "FunASR",         service: "voice", capability: ["stt"] },
  { value: "sensevoice",            label: "SenseVoice",     service: "voice", capability: ["stt"] },
];

/** Lookup map: provider slug → ProviderEntry. First entry wins to preserve primary service mapping. */
export const PROVIDER_MAP = new Map<string, ProviderEntry>();
for (const p of PROVIDERS) {
  if (!PROVIDER_MAP.has(p.value)) {
    PROVIDER_MAP.set(p.value, p);
  }
}

/** CONTRACT: returns the slug itself when unknown. */
export function getProviderLabel(slug: string | null | undefined): string {
  if (!slug) return "";
  return PROVIDER_MAP.get(slug)?.label ?? slug;
}

/** CONTRACT: returns null for unknown slugs. */
export function getProviderService(slug: string): CredentialServiceType | null {
  return PROVIDER_MAP.get(slug)?.service ?? null;
}

/** CONTRACT: returns null for unknown slugs. */
export function getProviderCapability(slug: string): string[] | null {
  return PROVIDER_MAP.get(slug)?.capability ?? null;
}

/** Service category labels for display. */
export const SERVICE_LABELS: Record<CredentialServiceType, string> = {
  llm: "LLM",
  agent: "Agent Platform",
  search: "Search",
  observability: "Observability",
  integration: "Integration",
  datasource: "Data Source",
  calendar: "Calendar",
  voice: "Voice",
  other: "Other",
};
