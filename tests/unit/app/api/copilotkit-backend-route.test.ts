import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const {
  getSessionMock,
  runWithAgentsMock,
  resolveTranscriptionServiceMock,
  entityCatalogListMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  runWithAgentsMock: vi.fn(),
  resolveTranscriptionServiceMock: vi.fn(),
  entityCatalogListMock: vi.fn(),
}));

vi.mock("@/lib/auth/auth-instance", () => ({
  getSession: getSessionMock,
}));

vi.mock("@/lib/backends/runtime.server", () => ({
  runWithAgents: runWithAgentsMock,
}));

vi.mock("@/lib/voice/transcription.server", () => ({
  resolveTranscriptionService: resolveTranscriptionServiceMock,
}));

vi.mock("@/lib/backends/entity-catalog", () => ({
  EntityCatalog: {
    list: entityCatalogListMock,
  },
}));

import { GET, POST } from "@/app/api/copilotkit/[...path]/route";
import { CREDENTIAL_ID_HEADER } from "@/lib/http/chat-headers";
import { EDITOR_USER, createMockSession } from "tests/unit/fixtures";

const OWNER_ID = "00000000-0000-4000-8000-000000000001";
const CREDENTIAL_ID = "11111111-2222-4333-8444-555555555555";

describe("/api/copilotkit/[...path] backend route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockResolvedValue(
      createMockSession({ ...EDITOR_USER, id: OWNER_ID }),
    );
    runWithAgentsMock.mockResolvedValue(
      Response.json({ text: "hello world" }),
    );
  });

  it("routes /api/copilotkit/transcribe through resolveTranscriptionService", async () => {
    const fakeService = { transcribeFile: vi.fn() };
    resolveTranscriptionServiceMock.mockResolvedValue(fakeService);

    const req = new NextRequest("http://localhost:9300/api/copilotkit/transcribe", {
      method: "POST",
    });
    const res = await POST(req, { params: Promise.resolve({ path: ["transcribe"] }) });

    expect(res.status).toBe(200);
    expect(resolveTranscriptionServiceMock).toHaveBeenCalledWith(OWNER_ID);
    expect(runWithAgentsMock).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        endpoint: "/api/copilotkit",
        entitySource: "backend",
        trimMessages: false,
        transcriptionService: fakeService,
        diag: { userId: OWNER_ID },
      }),
    );
  });

  it("passes resolved transcriptionService to /api/copilotkit/info", async () => {
    const fakeService = { transcribeFile: vi.fn() };
    resolveTranscriptionServiceMock.mockResolvedValue(fakeService);
    entityCatalogListMock.mockResolvedValue([
      { id: "agent-a", kind: "agent" },
    ]);

    const req = new NextRequest("http://localhost:9300/api/copilotkit/info", {
      method: "GET",
      headers: { [CREDENTIAL_ID_HEADER]: CREDENTIAL_ID },
    });
    const res = await GET(req, { params: Promise.resolve({ path: ["info"] }) });

    expect(res.status).toBe(200);
    expect(resolveTranscriptionServiceMock).toHaveBeenCalledWith(OWNER_ID);
    expect(runWithAgentsMock).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        endpoint: "/api/copilotkit",
        entitySource: "backend",
        transcriptionService: fakeService,
        diag: { userId: OWNER_ID },
      }),
    );
  });

  it("still returns empty runtime info for /api/copilotkit/threads", async () => {
    const req = new NextRequest("http://localhost:9300/api/copilotkit/threads", {
      method: "GET",
    });
    const res = await GET(req, { params: Promise.resolve({ path: ["threads"] }) });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agents: [], actions: [] });
    expect(runWithAgentsMock).not.toHaveBeenCalled();
  });
});
