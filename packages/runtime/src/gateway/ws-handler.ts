// WebSocket RPC message dispatch extracted from RuntimeGateway.
import type { NangoKernel } from "@nango/kernel";
import {
  NangoError,
  WsClientMessageSchema,
  isNangoError,
  type WorkspaceContext,
  type WsServerMessage,
} from "@nango/shared";
import type { WSContext } from "hono/ws";
import type { ApplySensitiveResult } from "../guardrails/privacy.js";
import { resolveSubmissionTarget, type ExternalAgentRef } from "../harness/target-resolver.js";
import type { WorkspaceManager } from "../workspace/watcher.js";

export interface WsHandlerHost {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  getExternalAgents(): ExternalAgentRef[];
  getSocketUser(ws: WSContext): string | undefined;
  bindSessionToSocket(ws: WSContext, sessionId: string, clearPrevious?: boolean): void;
  setSessionContext(sessionId: string, ctx: WorkspaceContext): void;
  resolveValidatedWorkingDir(raw: string | null | undefined): string | null | undefined;
  sanitizeUserInput?(text: string): ApplySensitiveResult;
  resolvePendingClientTool(callId: string, ok: boolean, result?: unknown, error?: string): void;
  send(ws: WSContext, msg: WsServerMessage): void;
}

export function handleGatewayWsMessage(host: WsHandlerHost, ws: WSContext, raw: string): void {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    host.send(ws, { type: "error", code: "INVALID_JSON", message: "Malformed JSON frame" });
    return;
  }

  const parsed = WsClientMessageSchema.safeParse(parsedJson);
  if (!parsed.success) {
    host.send(ws, {
      type: "error",
      code: "INVALID_MESSAGE",
      message: parsed.error.issues[0]?.message ?? "Invalid WS message",
    });
    return;
  }

  const msg = parsed.data;
  if (msg.type === "ping") {
    host.send(ws, { type: "pong" });
    return;
  }

  if (msg.type === "client_tool.result") {
    host.resolvePendingClientTool(msg.callId, msg.ok, msg.result, msg.error);
    return;
  }

  const ackOk = (data?: unknown) => {
    if (msg.requestId) host.send(ws, { type: "rpc.ack", requestId: msg.requestId, ok: true, data });
  };

  const userId = host.getSocketUser(ws);
  if (!userId) {
    ws.close(1008, "Authentication required");
    return;
  }
  try {
    if (msg.type === "session.create") {
      const workingDir = host.resolveValidatedWorkingDir(msg.workingDir);
      const session = host.kernel.createSession({
        userId,
        activeAgentId: msg.activeAgentId,
        workingDir,
      });
      host.bindSessionToSocket(ws, session.id);
      ackOk({ session });
    } else if (msg.type === "session.subscribe") {
      const session = host.kernel.store.assertSessionOwner(msg.sessionId, userId);
      host.bindSessionToSocket(ws, msg.sessionId, true);
      const board = host.kernel.getTaskBoard({ sessionId: msg.sessionId, userId });
      const pendingInteractions = board.flatMap((b) => b.pendingInteractions);
      const events = msg.afterEventId
        ? host.kernel.store.history.listSessionEventsForReplay(msg.sessionId, msg.afterEventId)
        : undefined;
      const lastEventId =
        events && events.length > 0
          ? events[events.length - 1]!.id
          : host.kernel.store.history.getLastSessionEventId(msg.sessionId);
      ackOk({
        sessionId: msg.sessionId,
        session,
        board,
        pendingInteractions,
        lastEventId,
        ...(events ? { events } : {}),
      });
    } else if (msg.type === "run.start") {
      const attachments = msg.attachments ?? [];
      if (!msg.goal.trim() && attachments.length === 0) {
        throw new NangoError("INVALID_STATE", "Message text or attachment is required.");
      }
      const goalCheck = host.sanitizeUserInput
        ? host.sanitizeUserInput(msg.goal)
        : { text: msg.goal, blocked: false, hits: [] };
      for (const hit of goalCheck.hits) {
        host.kernel.store.history.appendSecurityAuditEvent({
          userId,
          sessionId: msg.sessionId,
          nodeId: "ingress.sensitive",
          action: hit.action,
          ruleOrGuard: hit.ruleId,
          summary: `${goalCheck.blocked ? "Blocked" : "Matched"} input (${hit.ruleName}, ${hit.count}x)`,
        });
      }
      if (goalCheck.blocked) {
        throw new NangoError(
          "POLICY_DENIED",
          goalCheck.blockReason ?? "Input blocked by sensitive-data guardrail.",
        );
      }
      const safeGoal = goalCheck.text;
      let safeTitle = msg.title;
      if (safeTitle && host.sanitizeUserInput) {
        const titleCheck = host.sanitizeUserInput(safeTitle);
        for (const hit of titleCheck.hits) {
          host.kernel.store.history.appendSecurityAuditEvent({
            userId,
            sessionId: msg.sessionId,
            nodeId: "ingress.sensitive",
            action: hit.action,
            ruleOrGuard: hit.ruleId,
            summary: `${titleCheck.blocked ? "Blocked" : "Matched"} title (${hit.ruleName}, ${hit.count}x)`,
          });
        }
        if (titleCheck.blocked) {
          throw new NangoError(
            "POLICY_DENIED",
            titleCheck.blockReason ?? "Title blocked by sensitive-data guardrail.",
          );
        }
        safeTitle = titleCheck.text;
      }
      const session = host.kernel.store.assertSessionOwner(msg.sessionId, userId);
      host.bindSessionToSocket(ws, msg.sessionId);
      if (msg.workspaceContext) {
        host.setSessionContext(msg.sessionId, msg.workspaceContext);
      }

      // 1. Deduplicate by clientRequestId BEFORE handling answer-by-chat or creating a new task.
      if (msg.clientRequestId) {
        const existingInt = host.kernel.store.getInteractionByClientRequestId(msg.clientRequestId);
        if (existingInt) {
          host.kernel.store.assertInteractionOwner(existingInt.id, userId);
          ackOk({
            task: host.kernel.store.getTask(existingInt.taskId),
            answeredInteraction: existingInt,
          });
          return;
        }
        const existingTask = host.kernel.store.getTaskByClientRequestId(
          msg.sessionId,
          msg.clientRequestId,
        );
        if (existingTask) {
          ackOk({ task: existingTask });
          return;
        }
      }

      // 2. Explicit answer-by-chat: only resolve an interaction when the client names it via answersInteractionId.
      if (msg.answersInteractionId) {
        const target = host.kernel.store.assertInteractionOwner(msg.answersInteractionId, userId);
        const parentTask = host.kernel.store.getTask(target.taskId);
        if (target.status === "resolved") {
          ackOk({ task: parentTask, answeredInteraction: target });
          return;
        }
        if (
          target.status === "pending" &&
          (target.kind === "choice" || target.kind === "question")
        ) {
          const text = safeGoal.trim();
          const answeredInteraction = host.kernel.resolveInteraction(
            target.id,
            { approved: true, answeredBy: "chat", text, answer: text },
            userId,
            msg.clientRequestId ?? null,
          );
          ackOk({ task: parentTask, answeredInteraction });
          return;
        }
        throw new NangoError(
          "INVALID_STATE",
          `Interaction '${target.id}' is ${target.status} and can no longer be answered.`,
        );
      }
      const validatedWorkingDir = host.resolveValidatedWorkingDir(msg.workingDir);
      const fallbackTitle = attachments[0]?.name ?? "Image attachment";
      if (!session.title) {
        const autoTitle = (safeTitle ?? (safeGoal.trim() || fallbackTitle)).trim().slice(0, 80);
        if (autoTitle) host.kernel.store.updateSession(msg.sessionId, { title: autoTitle });
      }
      if (validatedWorkingDir !== undefined && validatedWorkingDir !== session.workingDir) {
        host.kernel.store.updateSession(msg.sessionId, { workingDir: validatedWorkingDir });
      }
      if (msg.timezone && msg.timezone !== session.timezone) {
        host.kernel.store.updateSession(msg.sessionId, { timezone: msg.timezone });
      }
      const resolvedTarget = resolveSubmissionTarget({
        workspace: host.workspace.getSnapshot(),
        externalAgents: host.getExternalAgents(),
        targetId: session.activeAgentId,
        requestedStrategy: msg.strategy,
      });
      const effectiveApprovalMode = msg.approvalMode ?? resolvedTarget.approvalMode;
      const effectiveApprovalSource = msg.approvalMode
        ? ("chat_override" as const)
        : resolvedTarget.approvalModeSource;
      const taskInput: Record<string, unknown> = {};
      if (attachments.length > 0) taskInput.attachments = attachments;
      const task = host.kernel.submitTask({
        sessionId: msg.sessionId,
        userId,
        agentId: resolvedTarget.agentId,
        executorKind: resolvedTarget.executorKind,
        title: safeTitle ?? (safeGoal.trim() || fallbackTitle).slice(0, 60),
        goal: safeGoal,
        input: Object.keys(taskInput).length > 0 ? taskInput : undefined,
        strategy: resolvedTarget.strategy,
        workingDir: validatedWorkingDir,
        approvalMode: effectiveApprovalMode,
        approvalModeSource: effectiveApprovalSource,
        clientRequestId: msg.clientRequestId ?? null,
      });
      ackOk({ task });
    } else if (msg.type === "steering.send") {
      const check = host.sanitizeUserInput
        ? host.sanitizeUserInput(msg.text)
        : { text: msg.text, blocked: false, hits: [] };
      for (const hit of check.hits) {
        host.kernel.store.history.appendSecurityAuditEvent({
          userId,
          sessionId: msg.sessionId,
          nodeId: "ingress.sensitive",
          action: hit.action,
          ruleOrGuard: hit.ruleId,
          summary: `${check.blocked ? "Blocked" : "Matched"} steering (${hit.ruleName}, ${hit.count}x)`,
        });
      }
      if (check.blocked) {
        throw new NangoError(
          "POLICY_DENIED",
          check.blockReason ?? "Input blocked by sensitive-data guardrail.",
        );
      }
      const item = host.kernel.enqueueSteering(msg.sessionId, check.text, userId);
      host.bindSessionToSocket(ws, msg.sessionId);
      ackOk({ item });
    } else if (msg.type === "followup.send") {
      const check = host.sanitizeUserInput
        ? host.sanitizeUserInput(msg.text)
        : { text: msg.text, blocked: false, hits: [] };
      for (const hit of check.hits) {
        host.kernel.store.history.appendSecurityAuditEvent({
          userId,
          sessionId: msg.sessionId,
          nodeId: "ingress.sensitive",
          action: hit.action,
          ruleOrGuard: hit.ruleId,
          summary: `${check.blocked ? "Blocked" : "Matched"} follow-up (${hit.ruleName}, ${hit.count}x)`,
        });
      }
      if (check.blocked) {
        throw new NangoError(
          "POLICY_DENIED",
          check.blockReason ?? "Input blocked by sensitive-data guardrail.",
        );
      }
      const item = host.kernel.enqueueFollowUp(msg.sessionId, check.text, userId);
      host.bindSessionToSocket(ws, msg.sessionId);
      ackOk({ item });
    } else if (msg.type === "interaction.resolve") {
      let decision = msg.decision;
      if (host.sanitizeUserInput && decision !== null && decision !== undefined) {
        const sanitizeFn = host.sanitizeUserInput;
        let blockedReason: string | undefined;
        const collectedHits: Array<{
          ruleId: string;
          ruleName: string;
          action: string;
          count: number;
        }> = [];
        const walkDecision = (val: unknown): unknown => {
          if (typeof val === "string") {
            const res = sanitizeFn(val);
            if (res.hits.length > 0) collectedHits.push(...res.hits);
            if (res.blocked && !blockedReason) {
              blockedReason = res.blockReason ?? "Input blocked by sensitive-data guardrail.";
            }
            return res.text;
          }
          if (Array.isArray(val)) return val.map(walkDecision);
          if (val && typeof val === "object") {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
              out[k] = walkDecision(v);
            }
            return out;
          }
          return val;
        };
        decision = walkDecision(decision);
        if (collectedHits.length > 0) {
          const interactionRec = host.kernel.store.getInteraction(msg.interactionId);
          const taskRec = interactionRec ? host.kernel.store.getTask(interactionRec.taskId) : null;
          for (const hit of collectedHits) {
            host.kernel.store.history.appendSecurityAuditEvent({
              userId,
              sessionId: taskRec?.sessionId ?? null,
              nodeId: "ingress.sensitive",
              action: hit.action,
              ruleOrGuard: hit.ruleId,
              summary: `${blockedReason ? "Blocked" : "Matched"} interaction reply (${hit.ruleName}, ${hit.count}x)`,
            });
          }
        }
        if (blockedReason) {
          throw new NangoError("POLICY_DENIED", blockedReason);
        }
      }
      const interaction = host.kernel.resolveInteraction(msg.interactionId, decision, userId);
      ackOk({ interaction });
    } else if (msg.type === "task.cancel") {
      host.kernel.cancelTask(msg.taskId, userId);
      ackOk({ taskId: msg.taskId });
    } else if (msg.type === "task.retry") {
      const task = host.kernel.retryTask(msg.taskId, userId);
      ackOk({ task });
    } else if (msg.type === "board.get") {
      ackOk({ items: host.kernel.getTaskBoard({ sessionId: msg.sessionId, userId }) });
    }
  } catch (err) {
    const code = isNangoError(err) ? err.code : "INTERNAL";
    const error = err instanceof Error ? err.message : String(err);
    if (msg.requestId) {
      host.send(ws, { type: "rpc.ack", requestId: msg.requestId, ok: false, code, error });
    } else {
      host.send(ws, { type: "error", code, message: error });
    }
  }
}
