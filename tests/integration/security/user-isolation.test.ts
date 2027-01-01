import { startFakeLlm } from "@nango/testkit/fake-llm";
import { startTestRuntime } from "@nango/testkit/runtime";
import { agentDef, llmCredential } from "@nango/testkit/seed";
import { describe, expect, it } from "vitest";

const ADMIN_PASSWORD = "AdminPassword123!";
const BOB_PASSWORD = "BobPassword123!";

describe("L2 Security: Cross-user isolation (admin vs member)", () => {
  it("isolates sessions, task board, WS events, credentials unlock, and personal memory", async () => {
    const llm = await startFakeLlm();
    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });

    const admin = await rt.admin({ password: ADMIN_PASSWORD });
    const bob = await rt.member("bob", { password: BOB_PASSWORD });

    // 1. Admin creates a session and completes a run over WS while Bob is connected on WS.
    const adminWs = await admin.ws();
    const bobWs = await bob.ws();

    const { session: adminSession } = await adminWs.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await adminWs.rpc({ type: "session.subscribe", sessionId: adminSession.id });

    const started = await adminWs.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: adminSession.id,
      goal: "Admin private task",
    });
    await adminWs.waitForEvent("run.finished", (ev) => ev.taskId === started.task.id);

    // Interactive foreground chat turns must NOT create outbox notifications.
    const adminChatNotifs = await admin.get<{ items: Array<{ id: string }> }>("/api/notifications");
    expect(adminChatNotifs.status).toBe(200);
    expect(adminChatNotifs.body.items).toHaveLength(0);

    // Bob's board & session list must not contain admin's data.
    const bobBoard = await bob.get<{ items: Array<{ task: { id: string } }> }>("/api/board");
    expect(bobBoard.status).toBe(200);
    expect(bobBoard.body.items).toHaveLength(0);

    const bobSessions = await bob.get<{ items: Array<{ id: string }> }>("/api/sessions");
    expect(bobSessions.status).toBe(200);
    expect(bobSessions.body.items.some((s) => s.id === adminSession.id)).toBe(false);

    // Direct access to admin's session and WS subscription must fail.
    const directEvents = await bob.get(`/api/sessions/${adminSession.id}/events`);
    expect([403, 404]).toContain(directEvents.status);

    await expect(
      bobWs.rpc({ type: "session.subscribe", sessionId: adminSession.id }),
    ).rejects.toThrow();

    // Bob must never have received any event belonging to admin's session.
    const leakedToBob = bobWs.messages.filter(
      (m) => m.type === "event" && m.event.sessionId === adminSession.id,
    );
    expect(leakedToBob).toHaveLength(0);

    // 2. Credential unlock scoping: admin unlocks shared + own; member unlocks own only.
    const adminPersonal = await admin.post<{ item: { id: string } }>(
      "/api/credentials",
      llmCredential({
        name: "admin-personal-cred",
        baseUrl: llm.baseUrl,
        apiKey: "sk-admin-personal-secret",
        ownerUserId: admin.userId,
      }),
    );
    expect(adminPersonal.status).toBe(201);

    const bobPersonal = await bob.post<{ item: { id: string } }>(
      "/api/credentials",
      llmCredential({
        name: "bob-personal-cred",
        baseUrl: llm.baseUrl,
        apiKey: "sk-bob-personal-secret",
        ownerUserId: bob.userId,
      }),
    );
    expect(bobPersonal.status).toBe(201);

    // Wrong password rejected.
    expect((await bob.post("/api/credentials/unlock", { password: "WrongPassword!" })).status).toBe(
      401,
    );

    const bobUnlocked = await bob.post<{ secrets: Record<string, unknown> }>(
      "/api/credentials/unlock",
      { password: BOB_PASSWORD },
    );
    expect(bobUnlocked.status).toBe(200);
    const bobSecretJson = JSON.stringify(bobUnlocked.body.secrets);
    expect(bobSecretJson).toContain("sk-bob-personal-secret");
    expect(bobSecretJson).not.toContain("sk-admin-personal-secret");
    expect(bobSecretJson).not.toContain("sk-testkit-fake-key-123456");

    const adminUnlocked = await admin.post<{ secrets: Record<string, unknown> }>(
      "/api/credentials/unlock",
      { password: ADMIN_PASSWORD },
    );
    expect(adminUnlocked.status).toBe(200);
    const adminSecretJson = JSON.stringify(adminUnlocked.body.secrets);
    expect(adminSecretJson).toContain("sk-admin-personal-secret");
    expect(adminSecretJson).toContain("sk-testkit-fake-key-123456");
    expect(adminSecretJson).not.toContain("sk-bob-personal-secret");

    // 3. Per-user memory (USER.md) isolation.
    const adminMemWrite = await admin.put("/api/memory", {
      target: "user",
      content: "ADMIN_ONLY_MEM_TOKEN",
    });
    expect(adminMemWrite.status).toBe(200);

    const bobMemRead = await bob.get<{ user: { content: string } }>("/api/memory");
    expect(bobMemRead.status).toBe(200);
    expect(bobMemRead.body.user.content).not.toContain("ADMIN_ONLY_MEM_TOKEN");

    // 4. Background task notifications: owner-only WS push, read persistence, and cross-user isolation.
    const schedSave = await admin.put("/api/workspace/schedules/notify-test-sched", {
      name: "Nightly check",
      enabled: true,
      targetType: "agent",
      targetId: "supervisor",
      goal: "Run nightly background check",
      startAt: new Date(Date.now() + 3_600_000).toISOString(),
      intervalValue: 1,
      intervalUnit: "day",
      timezone: "UTC",
    });
    expect(schedSave.status).toBe(200);

    const schedRun = await admin.post<{ task: { id: string } }>(
      "/api/workspace/schedules/notify-test-sched/run",
      {},
    );
    expect(schedRun.status).toBe(200);
    const bgTaskId = schedRun.body.task.id;

    const notifFrame = await adminWs.waitForMessage(
      (m) => m.type === "notification" && m.notification.taskId === bgTaskId,
    );
    expect(notifFrame.type).toBe("notification");
    const notifId = notifFrame.type === "notification" ? notifFrame.notification.id : "";

    const adminNotifs = await admin.get<{
      items: Array<{ id: string; taskId: string; readAt: string | null }>;
    }>("/api/notifications");
    expect(adminNotifs.status).toBe(200);
    expect(adminNotifs.body.items.some((n) => n.id === notifId && n.readAt === null)).toBe(true);

    // Bob must neither receive the WS notification nor see or mutate admin's notifications.
    const bobNotifs = await bob.get<{ items: Array<{ id: string }> }>("/api/notifications");
    expect(bobNotifs.status).toBe(200);
    expect(bobNotifs.body.items).toHaveLength(0);
    expect(bobWs.messages.filter((m) => m.type === "notification")).toHaveLength(0);
    expect((await bob.post(`/api/notifications/${notifId}/read`, {})).status).toBe(404);

    // Admin marks the notification read and unreadOnly list becomes empty.
    const marked = await admin.post<{ item: { id: string; readAt: string | null } }>(
      `/api/notifications/${notifId}/read`,
      {},
    );
    expect(marked.status).toBe(200);
    expect(marked.body.item.readAt).toBeTruthy();

    const adminUnread = await admin.get<{ items: Array<{ id: string }> }>(
      "/api/notifications?unreadOnly=true",
    );
    expect(adminUnread.status).toBe(200);
    expect(adminUnread.body.items).toHaveLength(0);
  });
});
