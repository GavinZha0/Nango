// Shared endpoint resolution and canonical event factory for external executors (A2A/AG-UI/CLI/REST).
import {
  NangoError,
  parseExternalAgentKey,
  type CanonicalEvent,
  type ExternalEndpointConfig,
  type RunContext,
} from "@nango/shared";

export function resolveEnabledEndpoint(
  getEndpoint: (endpointId: string) => ExternalEndpointConfig | undefined,
  agentId: string,
  label: string,
): { parsedKey: { endpointId: string; agentId: string }; endpointCfg: ExternalEndpointConfig } {
  const parsedKey = parseExternalAgentKey(agentId);
  if (!parsedKey) {
    throw new NangoError("INVALID_STATE", `Invalid ${label} agent key: '${agentId}'`);
  }
  const endpointCfg = getEndpoint(parsedKey.endpointId);
  if (!endpointCfg || !endpointCfg.enabled) {
    throw new NangoError("NOT_FOUND", `External endpoint '${parsedKey.endpointId}' unavailable`);
  }
  return { parsedKey, endpointCfg };
}

export type EventFactory = <T extends CanonicalEvent["type"]>(
  type: T,
  payload: Extract<CanonicalEvent, { type: T }>["payload"],
  raw?: unknown,
) => CanonicalEvent;

export function createEventFactory(ctx: RunContext): EventFactory {
  let seq = 1;
  return (type, payload, raw) =>
    ({
      type,
      runId: ctx.run.id,
      taskId: ctx.task.id,
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      stepNo: 1,
      seq: seq++,
      timestamp: new Date().toISOString(),
      payload,
      ...(raw !== undefined ? { raw } : {}),
    }) as CanonicalEvent;
}
