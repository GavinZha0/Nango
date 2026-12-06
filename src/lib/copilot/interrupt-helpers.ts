/**
 * Pure helpers for AG-UI `useInterrupt` payloads (standard AG-UI v1.0.5
 * `Interrupt[]` + legacy LangGraph `on_interrupt` custom events) and
 * server-side interrupt-resume detection. Kept React- and CopilotKit-free
 * so unit tests run directly in Node.
 */

export interface InterruptLike {
  id: string;
  reason: string;
  message?: string;
  toolCallId?: string;
  responseSchema?: Record<string, unknown>;
  expiresAt?: string;
  metadata?: Record<string, unknown>;
  subagentRunId?: string;
}

export interface LegacyInterruptEventLike {
  name: string;
  value: unknown;
}

export type InterruptInputMode = "confirm" | "select" | "text" | "json";

export interface NormalizedInterruptItem {
  id: string;
  kind: "standard" | "legacy";
  title: string;
  message: string;
  reason?: string;
  mode: InterruptInputMode;
  options?: string[];
  /** When `mode === "confirm"`, shape to send to `resolve()` for approve/reject. */
  confirmPayloadStyle?: "boolean" | "approved-object";
  /** Pretty-printed JSON starter template when `mode === "json"`. */
  jsonTemplate?: string;
  details?: Record<string, unknown>;
  expiresAt?: string;
  isExpired: boolean;
}

const APPROVAL_REASON_RE = /approv|confirm|permission|consent/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns true when `expiresAt` is a valid ISO timestamp strictly in the past. */
export function isInterruptExpiredAt(
  expiresAt: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) return false;
  return parsed <= nowMs;
}

function humanizeReason(reason: string): string {
  const cleaned = reason.replace(/[_-]+/g, " ").trim();
  if (!cleaned) return "Action Required";
  return cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function readStringOptions(schemaOrObj: Record<string, unknown> | undefined): string[] | undefined {
  if (!schemaOrObj) return undefined;
  const candidate = Array.isArray(schemaOrObj.enum)
    ? schemaOrObj.enum
    : Array.isArray(schemaOrObj.options)
      ? schemaOrObj.options
      : Array.isArray(schemaOrObj.choices)
        ? schemaOrObj.choices
        : undefined;
  if (!candidate || candidate.length === 0) return undefined;
  const strings = candidate.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return strings.length === candidate.length ? strings : undefined;
}

function buildJsonTemplateFromSchema(schema: Record<string, unknown>): string {
  const props = isRecord(schema.properties) ? schema.properties : undefined;
  if (!props || Object.keys(props).length === 0) return "{}";
  const skeleton: Record<string, unknown> = {};
  for (const [key, rawDef] of Object.entries(props)) {
    const def = isRecord(rawDef) ? rawDef : {};
    if (def.default !== undefined) {
      skeleton[key] = def.default;
    } else if (Array.isArray(def.enum) && def.enum.length > 0) {
      skeleton[key] = def.enum[0];
    } else if (def.type === "boolean") {
      skeleton[key] = false;
    } else if (def.type === "number" || def.type === "integer") {
      skeleton[key] = 0;
    } else if (def.type === "array") {
      skeleton[key] = [];
    } else if (def.type === "object") {
      skeleton[key] = {};
    } else {
      skeleton[key] = "";
    }
  }
  return JSON.stringify(skeleton, null, 2);
}

function isSimpleApprovedObjectSchema(schema: Record<string, unknown>): boolean {
  if (schema.type !== "object" || !isRecord(schema.properties)) return false;
  const keys = Object.keys(schema.properties);
  if (keys.length !== 1 || keys[0] !== "approved") return false;
  const approvedProp = schema.properties.approved;
  return isRecord(approvedProp) && approvedProp.type === "boolean";
}

function inferModeFromSchemaAndReason(
  schema: Record<string, unknown> | undefined,
  reason: string | undefined,
  fallbackObj?: Record<string, unknown>,
): Pick<NormalizedInterruptItem, "mode" | "options" | "confirmPayloadStyle" | "jsonTemplate"> {
  const enumOptions = readStringOptions(schema) ?? readStringOptions(fallbackObj);
  if (enumOptions && enumOptions.length > 0) {
    return { mode: "select", options: enumOptions };
  }

  if (schema) {
    if (schema.type === "boolean") {
      return { mode: "confirm", confirmPayloadStyle: "boolean" };
    }
    if (isSimpleApprovedObjectSchema(schema)) {
      return { mode: "confirm", confirmPayloadStyle: "approved-object" };
    }
    if (schema.type === "object") {
      return { mode: "json", jsonTemplate: buildJsonTemplateFromSchema(schema) };
    }
    if (schema.type === "string") {
      return { mode: "text" };
    }
  }

  if (reason && APPROVAL_REASON_RE.test(reason)) {
    return { mode: "confirm", confirmPayloadStyle: "boolean" };
  }

  if (fallbackObj) {
    const typeHint = typeof fallbackObj.type === "string" ? fallbackObj.type : undefined;
    if (typeHint && APPROVAL_REASON_RE.test(typeHint)) {
      return { mode: "confirm", confirmPayloadStyle: "boolean" };
    }
  }

  return { mode: "text" };
}

function extractLegacyText(obj: Record<string, unknown>): string | undefined {
  for (const key of ["message", "question", "prompt", "description", "instruction", "text"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function stripConsumedLegacyFields(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const ignored = new Set(["message", "question", "prompt", "description", "instruction", "text", "title", "reason", "options", "choices"]);
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!ignored.has(k) && v !== undefined) rest[k] = v;
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Normalize either standard AG-UI `interrupts[]` or a legacy LangGraph
 * `on_interrupt` event into uniform renderable items.
 */
export function normalizeInterruptItems(
  input: {
    interrupts?: readonly InterruptLike[];
    event?: LegacyInterruptEventLike | null;
  },
  nowMs: number = Date.now(),
): NormalizedInterruptItem[] {
  const standard = input.interrupts;
  if (Array.isArray(standard) && standard.length > 0) {
    return standard.map((item) => {
      const schema = isRecord(item.responseSchema) ? item.responseSchema : undefined;
      const inferred = inferModeFromSchemaAndReason(schema, item.reason);
      const details =
        isRecord(item.metadata) && Object.keys(item.metadata).length > 0
          ? item.metadata
          : undefined;
      return {
        id: item.id,
        kind: "standard",
        title: humanizeReason(item.reason),
        message:
          item.message?.trim() ||
          `The agent paused (${item.reason}) and requires your response to continue.`,
        reason: item.reason,
        ...inferred,
        details,
        expiresAt: item.expiresAt,
        isExpired: isInterruptExpiredAt(item.expiresAt, nowMs),
      };
    });
  }

  const event = input.event;
  if (!event) return [];

  const raw = event.value;
  if (typeof raw === "string") {
    return [
      {
        id: "legacy-interrupt",
        kind: "legacy",
        title: "Action Required",
        message: raw.trim() || "The agent paused and requires your response to continue.",
        mode: "text",
        isExpired: false,
      },
    ];
  }

  if (isRecord(raw)) {
    const title =
      typeof raw.title === "string" && raw.title.trim().length > 0
        ? raw.title.trim()
        : typeof raw.reason === "string" && raw.reason.trim().length > 0
          ? humanizeReason(raw.reason)
          : "Action Required";
    const reason = typeof raw.reason === "string" ? raw.reason : undefined;
    const schema = isRecord(raw.responseSchema) ? raw.responseSchema : undefined;
    const inferred = inferModeFromSchemaAndReason(schema, reason, raw);
    const message =
      extractLegacyText(raw) ??
      "The agent paused and requires your response to continue.";

    return [
      {
        id: "legacy-interrupt",
        kind: "legacy",
        title,
        message,
        reason,
        ...inferred,
        details: stripConsumedLegacyFields(raw),
        isExpired: false,
      },
    ];
  }

  return [
    {
      id: "legacy-interrupt",
      kind: "legacy",
      title: "Action Required",
      message: raw !== undefined && raw !== null ? String(raw) : "The agent paused and requires your response.",
      mode: "text",
      isExpired: false,
    },
  ];
}

/** Build the payload passed to `resolve()` for a confirm-mode interrupt. */
export function buildConfirmPayload(
  approved: boolean,
  style: NormalizedInterruptItem["confirmPayloadStyle"],
): boolean | { approved: boolean } {
  return style === "approved-object" ? { approved } : approved;
}

/**
 * Inspect an AG-UI `/run` POST body for either standard `resume[]` entries or
 * legacy LangGraph `forwardedProps.command.resume`.
 */
export function extractInterruptResumeTask(body: {
  resume?: unknown;
  forwardedProps?: unknown;
}): string | null {
  if (Array.isArray(body.resume) && body.resume.length > 0) {
    const summary = body.resume
      .map((entry) => {
        if (!isRecord(entry)) return "";
        const status = typeof entry.status === "string" ? entry.status : "resolved";
        const payload = entry.payload !== undefined ? ` ${safeCompactJson(entry.payload)}` : "";
        return `${status}${payload}`;
      })
      .filter(Boolean)
      .join("; ");
    return `[Interrupt resume] ${summary || "resumed"}`.slice(0, 1000);
  }

  if (isRecord(body.forwardedProps) && isRecord(body.forwardedProps.command)) {
    const legacyResume = body.forwardedProps.command.resume;
    if (legacyResume !== undefined) {
      return `[Interrupt resume] ${safeCompactJson(legacyResume)}`.slice(0, 1000);
    }
  }

  return null;
}

function safeCompactJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Validate a persisted `RUN_FINISHED.outcome` payload for `/connect` replay.
 * Returns the outcome only when it is a standard `"interrupt"` outcome with
 * at least one non-expired interrupt so stale or expired prompts never reappear.
 */
export function extractActiveInterruptOutcome(
  rawOutcome: unknown,
  nowMs: number = Date.now(),
): { type: "interrupt"; interrupts: InterruptLike[] } | undefined {
  if (!isRecord(rawOutcome) || rawOutcome.type !== "interrupt") return undefined;
  if (!Array.isArray(rawOutcome.interrupts) || rawOutcome.interrupts.length === 0) {
    return undefined;
  }

  const valid: InterruptLike[] = [];
  for (const item of rawOutcome.interrupts) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || typeof item.reason !== "string") continue;
    const expiresAt = typeof item.expiresAt === "string" ? item.expiresAt : undefined;
    if (isInterruptExpiredAt(expiresAt, nowMs)) continue;
    valid.push(item as unknown as InterruptLike);
  }

  return valid.length > 0 ? { type: "interrupt", interrupts: valid } : undefined;
}
