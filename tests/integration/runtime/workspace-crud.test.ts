import { startTestRuntime } from "@nango/testkit/runtime";
import { describe, expect, it } from "vitest";

interface WorkspaceSnapshotDto {
  agents: Array<{ id: string; name?: string }>;
  skills: Array<{ id: string; name?: string }>;
  kbs: Array<{ id: string; name?: string }>;
  schedules: Array<{ id: string; name?: string }>;
  sshHosts: Array<{ id: string; name?: string }>;
  dataSources: Array<{ id: string; name?: string }>;
  mcpServers: Array<{ id: string; args?: string[] }>;
  externalEndpoints: Array<{ id: string; name?: string }>;
}

interface CrudCase {
  family: string;
  id: string;
  path: string;
  createBody: Record<string, unknown>;
  updateBody: Record<string, unknown>;
  listFromWorkspace: (
    ws: WorkspaceSnapshotDto,
  ) => Array<{ id: string; name?: string; args?: string[] }>;
  expectedUpdated: (item: { id: string; name?: string; args?: string[] }) => unknown;
  expectedValue: unknown;
}

const CRUD_CASES: CrudCase[] = [
  {
    family: "agents",
    id: "crud-agent",
    path: "/api/workspace/agents/crud-agent",
    createBody: {
      name: "Agent V1",
      role: "specialist",
      credentialId: "cred-1",
      model: "gpt-4o-mini",
      systemPrompt: "v1",
    },
    updateBody: {
      name: "Agent V2",
      role: "specialist",
      credentialId: "cred-1",
      model: "gpt-4o",
      systemPrompt: "v2",
    },
    listFromWorkspace: (ws) => ws.agents,
    expectedUpdated: (x) => x.name,
    expectedValue: "Agent V2",
  },
  {
    family: "skills",
    id: "crud-skill",
    path: "/api/workspace/skills/crud-skill",
    createBody: { name: "Skill V1", description: "d1", body: "# V1" },
    updateBody: { name: "Skill V2", description: "d2", body: "# V2" },
    listFromWorkspace: (ws) => ws.skills,
    expectedUpdated: (x) => x.name,
    expectedValue: "Skill V2",
  },
  {
    family: "kb",
    id: "crud-kb",
    path: "/api/workspace/kb/crud-kb",
    createBody: { name: "KB V1", description: "d1", body: "# Index V1" },
    updateBody: { name: "KB V2", description: "d2", body: "# Index V2" },
    listFromWorkspace: (ws) => ws.kbs,
    expectedUpdated: (x) => x.name,
    expectedValue: "KB V2",
  },
  {
    family: "schedules",
    id: "crud-sched",
    path: "/api/workspace/schedules/crud-sched",
    createBody: {
      name: "Sched V1",
      enabled: true,
      targetType: "agent",
      targetId: "supervisor",
      goal: "g1",
      startAt: new Date(Date.now() + 3_600_000).toISOString(),
      intervalValue: 1,
      intervalUnit: "day",
      timezone: "UTC",
    },
    updateBody: {
      name: "Sched V2",
      enabled: false,
      targetType: "agent",
      targetId: "supervisor",
      goal: "g2",
      startAt: new Date(Date.now() + 7_200_000).toISOString(),
      intervalValue: 2,
      intervalUnit: "day",
      timezone: "UTC",
    },
    listFromWorkspace: (ws) => ws.schedules,
    expectedUpdated: (x) => x.name,
    expectedValue: "Sched V2",
  },
  {
    family: "ssh-hosts",
    id: "crud-ssh",
    path: "/api/workspace/ssh-hosts/crud-ssh",
    createBody: {
      name: "SSH V1",
      host: "10.0.0.1",
      port: 22,
      credentialRef: "ssh-cred",
      knownHostFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    },
    updateBody: {
      name: "SSH V2",
      host: "10.0.0.2",
      port: 2222,
      credentialRef: "ssh-cred",
      knownHostFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    },
    listFromWorkspace: (ws) => ws.sshHosts,
    expectedUpdated: (x) => x.name,
    expectedValue: "SSH V2",
  },
  {
    family: "data-sources",
    id: "crud-ds",
    path: "/api/workspace/data-sources/crud-ds",
    createBody: { name: "DS V1", provider: "sqlite", database: ":memory:" },
    updateBody: { name: "DS V2", provider: "sqlite", database: ":memory:", readOnly: true },
    listFromWorkspace: (ws) => ws.dataSources,
    expectedUpdated: (x) => x.name,
    expectedValue: "DS V2",
  },
  {
    family: "mcp",
    id: "crud-mcp",
    path: "/api/workspace/mcp/crud-mcp",
    createBody: { name: "MCP V1", transport: "stdio", command: "node", args: ["-v"] },
    updateBody: { name: "MCP V2", transport: "stdio", command: "node", args: ["-e", "1"] },
    listFromWorkspace: (ws) => ws.mcpServers,
    expectedUpdated: (x) => x.args,
    expectedValue: ["-e", "1"],
  },
  {
    family: "external-endpoints",
    id: "crud-ext",
    path: "/api/workspace/external-endpoints/crud-ext",
    createBody: {
      name: "Ext V1",
      kind: "a2a",
      urlTemplate: "http://127.0.0.1:19999/{agentId}",
      agentIds: ["demo"],
    },
    updateBody: {
      name: "Ext V2",
      kind: "a2a",
      urlTemplate: "http://127.0.0.1:19998/{agentId}",
      agentIds: ["demo"],
    },
    listFromWorkspace: (ws) => ws.externalEndpoints,
    expectedUpdated: (x) => x.name,
    expectedValue: "Ext V2",
  },
];

describe("L2 Runtime: Workspace asset CRUD & disk persistence", () => {
  it("round-trips create, update, reload from disk, and delete across all 8 asset families", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    for (const tc of CRUD_CASES) {
      const created = await admin.put(tc.path, tc.createBody);
      expect(created.status, `${tc.family} create`).toBe(200);

      const updated = await admin.put(tc.path, tc.updateBody);
      expect(updated.status, `${tc.family} update`).toBe(200);

      // Force disk reload to guarantee persistence is not in-memory only.
      expect((await admin.post("/api/workspace/reload", {})).status).toBe(200);
      const wsAfterReload = await admin.get<WorkspaceSnapshotDto>("/api/workspace");
      expect(wsAfterReload.status).toBe(200);
      const found = tc.listFromWorkspace(wsAfterReload.body).find((x) => x.id === tc.id);
      expect(found, `${tc.family} found after reload`).toBeDefined();
      expect(tc.expectedUpdated(found!), `${tc.family} updated value`).toEqual(tc.expectedValue);

      const deleted = await admin.delete(tc.path);
      expect(deleted.status, `${tc.family} delete`).toBe(200);

      const wsAfterDelete = await admin.get<WorkspaceSnapshotDto>("/api/workspace");
      expect(
        tc.listFromWorkspace(wsAfterDelete.body).some((x) => x.id === tc.id),
        `${tc.family} removed`,
      ).toBe(false);
    }
  });

  it("supports file create, read, rename, and delete inside Skills and KB folders", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    for (const kind of ["skills", "kb"] as const) {
      const id = `file-test-${kind}`;
      expect(
        (await admin.put(`/api/workspace/${kind}/${id}`, { name: id, body: "# Main" })).status,
      ).toBe(200);

      expect(
        (
          await admin.put(`/api/workspace/${kind}/${id}/file`, {
            path: "notes/a.md",
            content: "hello file",
          })
        ).status,
      ).toBe(200);

      const readRes = await admin.get<{ file: { content: string } }>(
        `/api/workspace/${kind}/${id}/file?path=notes/a.md`,
      );
      expect(readRes.status).toBe(200);
      expect(readRes.body.file.content).toBe("hello file");

      expect(
        (
          await admin.post(`/api/workspace/${kind}/${id}/file/rename`, {
            fromPath: "notes/a.md",
            toPath: "notes/b.md",
          })
        ).status,
      ).toBe(200);

      expect((await admin.delete(`/api/workspace/${kind}/${id}/file?path=notes/b.md`)).status).toBe(
        200,
      );
      expect((await admin.delete(`/api/workspace/${kind}/${id}`)).status).toBe(200);
    }
  });
});
