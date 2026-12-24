// Curated built-in MCP & OpenAPI Market presets (one-click templates).
import type { McpServerConfig } from "@nango/shared";

export interface MarketPreset {
  id: string;
  name: string;
  category: "search" | "browser" | "dev" | "docs";
  description: string;
  config: Omit<McpServerConfig, "id">;
}

export const MCP_MARKET_CATALOG: readonly MarketPreset[] = [
  {
    id: "searxng-local",
    name: "SearXNG (Local Zero-Process OpenAPI)",
    category: "search",
    description: "Privacy-first local web search via OpenAPI ingestion (no extra MCP process).",
    config: {
      transport: "openapi",
      baseUrl: "http://127.0.0.1:8080",
      specUrl: "http://127.0.0.1:8080/openapi.json",
      allowPrivateNetwork: true,
      readOnlyOnly: true,
      prefix: "searxng",
      enabled: true,
    },
  },
  {
    id: "playwright-mcp",
    name: "Playwright MCP",
    category: "browser",
    description: "Official Playwright browser automation MCP server for Web Auto & inspection.",
    config: {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      allowPrivateNetwork: false,
      readOnlyOnly: false,
      prefix: "playwright",
      enabled: true,
    },
  },
  {
    id: "context7",
    name: "Context7 Docs MCP",
    category: "docs",
    description: "Up-to-date library and framework documentation lookup.",
    config: {
      transport: "streamable-http",
      url: "https://mcp.context7.com/mcp",
      allowPrivateNetwork: false,
      readOnlyOnly: false,
      prefix: "context7",
      enabled: true,
    },
  },
  {
    id: "exa-search",
    name: "Exa Search MCP",
    category: "search",
    description: "Semantic web & code search via Exa MCP.",
    config: {
      transport: "streamable-http",
      url: "https://mcp.exa.ai/mcp",
      credentialRef: "exa-api-key",
      allowPrivateNetwork: false,
      readOnlyOnly: false,
      prefix: "exa",
      enabled: true,
    },
  },
  {
    id: "jina-reader",
    name: "Jina Search & Reader MCP",
    category: "search",
    description: "Web search and clean Markdown page extraction via Jina MCP.",
    config: {
      transport: "streamable-http",
      url: "https://mcp.jina.ai/sse",
      credentialRef: "jina-api-key",
      allowPrivateNetwork: false,
      readOnlyOnly: false,
      prefix: "jina",
      enabled: true,
    },
  },
  {
    id: "tavily-search",
    name: "Tavily Search MCP",
    category: "search",
    description: "AI-optimized web research via Tavily MCP.",
    config: {
      transport: "stdio",
      command: "npx",
      args: ["-y", "tavily-mcp@latest"],
      credentialRef: "tavily-api-key",
      allowPrivateNetwork: false,
      readOnlyOnly: false,
      prefix: "tavily",
      enabled: true,
    },
  },
  {
    id: "github-mcp",
    name: "GitHub MCP",
    category: "dev",
    description: "Repositories, issues, and pull requests via GitHub remote MCP.",
    config: {
      transport: "streamable-http",
      url: "https://api.githubcopilot.com/mcp/",
      credentialRef: "github-token",
      allowPrivateNetwork: false,
      readOnlyOnly: false,
      prefix: "github",
      enabled: true,
    },
  },
];
