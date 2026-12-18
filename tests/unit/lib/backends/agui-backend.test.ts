import { beforeEach, describe, expect, it, vi } from "vitest";

const { getAgentCredentialConfigByIdMock } = vi.hoisted(() => ({
  getAgentCredentialConfigByIdMock: vi.fn(),
}));

vi.mock("@/lib/credentials/lookup", () => ({
  getAgentCredentialConfigById: getAgentCredentialConfigByIdMock,
  onCredentialCacheInvalidated: vi.fn(),
}));

import { HttpAgent } from "@/lib/copilot/index.server";
import { aguiAdapter } from "@/lib/backends/agui/adapter";
import { aguiChatHandler } from "@/lib/backends/agui/chat.server";
import {
  fetchAguiEntitiesServer,
  resolveAguiEndpointUrl,
} from "@/lib/backends/agui/entity.server";

describe("Standalone AG-UI backend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("disables message trimming by default on adapter capabilities", () => {
    expect(aguiAdapter.provider).toBe("agui");
    expect(aguiAdapter.capabilities.trimMessages).toBe(false);
    expect(aguiAdapter.capabilities.entityKinds).toEqual(["agent"]);
  });

  describe("resolveAguiEndpointUrl", () => {
    it("returns normalized base URL for single-agent endpoints", () => {
      expect(resolveAguiEndpointUrl("http://localhost:8000/agui///")).toBe(
        "http://localhost:8000/agui",
      );
      expect(resolveAguiEndpointUrl("http://localhost:8000/agui/", "default")).toBe(
        "http://localhost:8000/agui",
      );
    });

    it("interpolates and URL-encodes {agentId} placeholders", () => {
      expect(
        resolveAguiEndpointUrl(
          "http://localhost:7878/agents/{agentId}/agui/",
          "researcher_1",
        ),
      ).toBe("http://localhost:7878/agents/researcher_1/agui");
      expect(
        resolveAguiEndpointUrl(
          "http://localhost:7878/agents/{agentId}/agui",
          "team/a b",
        ),
      ).toBe("http://localhost:7878/agents/team%2Fa%20b/agui");
    });
  });

  describe("fetchAguiEntitiesServer", () => {
    it("projects a single default entity using credentialName and description", async () => {
      const result = await fetchAguiEntitiesServer(
        "cred-1",
        "http://localhost:8000/agui",
        "none",
        {
          credentialName: "LangGraph Finance",
          metadata: { description: "Analyzes quarterly financial reports." },
        },
      );

      expect(result.errors).toEqual([]);
      expect(result.entities).toEqual([
        {
          id: "default",
          kind: "agent",
          name: "LangGraph Finance",
          description: "Analyzes quarterly financial reports.",
          provider: "agui",
          credentialId: "cred-1",
        },
      ]);
    });

    it("projects multiple entities from metadata.agentIds", async () => {
      const result = await fetchAguiEntitiesServer(
        "cred-2",
        "http://localhost:7878/agents/{agentId}/agui",
        "secret",
        {
          credentialName: "Agno AG-UI",
          metadata: {
            agentIds: ["researcher", "writer"],
            description: "Content production agents",
          },
        },
      );

      expect(result.errors).toEqual([]);
      expect(result.entities).toEqual([
        {
          id: "researcher",
          kind: "agent",
          name: "researcher",
          description: "Content production agents",
          provider: "agui",
          credentialId: "cred-2",
        },
        {
          id: "writer",
          kind: "agent",
          name: "writer",
          description: "Content production agents",
          provider: "agui",
          credentialId: "cred-2",
        },
      ]);
    });

    it("reports an error when {agentId} template is used without configured agentIds", async () => {
      const result = await fetchAguiEntitiesServer(
        "cred-3",
        "http://localhost:7878/agents/{agentId}/agui",
        "secret",
      );

      expect(result.entities).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].message).toContain("{agentId}");
    });

    it("reports an error for invalid endpoint URLs", async () => {
      const result = await fetchAguiEntitiesServer(
        "cred-4",
        "not-a-valid-url",
        "secret",
      );

      expect(result.entities).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].message).toContain("Invalid AG-UI endpoint URL");
    });
  });

  describe("aguiChatHandler.buildAgent", () => {
    it("constructs an HttpAgent with resolved URL and auth headers", async () => {
      getAgentCredentialConfigByIdMock.mockResolvedValue({
        id: "cred-agui-1",
        provider: "agui",
        type: "api_key",
        headerName: "X-Custom-Key",
        restUrl: "http://localhost:7878/agents/{agentId}/agui/",
        token: "sk-agui-secret",
      });

      const agent = await aguiChatHandler.buildAgent({
        credentialId: "cred-agui-1",
        agentId: "analyst",
        agentKind: "agent",
        userId: "user-1",
        endpoint: "/api/copilotkit",
      });

      expect(agent).toBeInstanceOf(HttpAgent);
      const httpAgent = agent as HttpAgent;
      expect(httpAgent.url).toBe("http://localhost:7878/agents/analyst/agui");
      expect(httpAgent.agentId).toBe("analyst");
      expect(httpAgent.headers).toEqual({ "X-Custom-Key": "sk-agui-secret" });
    });

    it("omits auth headers for anonymous placeholders", async () => {
      getAgentCredentialConfigByIdMock.mockResolvedValue({
        id: "cred-agui-2",
        provider: "agui",
        type: "bearer_token",
        restUrl: "http://localhost:8000/agui",
        token: "none",
      });

      const agent = await aguiChatHandler.buildAgent({
        credentialId: "cred-agui-2",
        agentId: "default",
        agentKind: "agent",
        userId: "user-1",
        endpoint: "/api/copilotkit",
      });

      expect(agent).toBeInstanceOf(HttpAgent);
      expect((agent as HttpAgent).headers).toEqual({});
    });

    it("returns a 503 Response when restUrl is missing", async () => {
      getAgentCredentialConfigByIdMock.mockResolvedValue({
        id: "cred-agui-3",
        provider: "agui",
        type: "bearer_token",
        restUrl: null,
        token: "tok",
      });

      const res = await aguiChatHandler.buildAgent({
        credentialId: "cred-agui-3",
        agentId: "default",
        agentKind: "agent",
        userId: "user-1",
        endpoint: "/api/copilotkit",
      });

      expect(res).toBeInstanceOf(Response);
      expect((res as Response).status).toBe(503);
    });
  });
});
