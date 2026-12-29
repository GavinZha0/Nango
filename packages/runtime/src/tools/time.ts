// Built-in Time ToolProvider: always-mounted get_current_datetime and turn-context time formatting.
import {
  NangoError,
  type CapabilityGrant,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";

export interface CurrentDateTimeResult {
  iso: string;
  date: string;
  time: string;
  weekday: string;
  timeZone: string;
  utcOffset: string;
}

export function isValidIanaTimeZone(tz: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: tz }));
  } catch {
    return false;
  }
}

export function getLocalTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function normalizeUtcOffset(rawOffset: string | undefined): string {
  if (!rawOffset || rawOffset === "GMT" || rawOffset === "UTC") return "Z";
  const m = /(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?/.exec(rawOffset);
  if (!m) return "Z";
  const sign = m[1]!;
  const hh = m[2]!.padStart(2, "0");
  const mm = (m[3] ?? "00").padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

export function formatDateTimeInZone(
  now: Date = new Date(),
  requestedTimeZone?: string | null,
): CurrentDateTimeResult {
  const timeZone = requestedTimeZone?.trim() || getLocalTimeZone();
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "long",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
  } catch {
    throw new NangoError(
      "INVALID_STATE",
      `Invalid IANA time zone '${timeZone}'. Pass an IANA name such as 'UTC', 'America/New_York', or 'Asia/Shanghai'.`,
    );
  }

  const parts = new Map<string, string>();
  for (const p of fmt.formatToParts(now)) {
    if (p.type !== "literal") parts.set(p.type, p.value);
  }
  const year = parts.get("year") ?? "1970";
  const month = parts.get("month") ?? "01";
  const day = parts.get("day") ?? "01";
  const rawHour = parts.get("hour") ?? "00";
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = parts.get("minute") ?? "00";
  const second = parts.get("second") ?? "00";
  const weekday = parts.get("weekday") ?? "Thursday";
  const utcOffset = normalizeUtcOffset(parts.get("timeZoneName"));
  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}:${second}`;
  return {
    iso: `${date}T${time}${utcOffset}`,
    date,
    time,
    weekday,
    timeZone,
    utcOffset,
  };
}

export function formatCurrentTimeTurnLine(
  sessionTimeZone?: string | null,
  now: Date = new Date(),
): string {
  const tz =
    sessionTimeZone && isValidIanaTimeZone(sessionTimeZone) ? sessionTimeZone : getLocalTimeZone();
  const info = formatDateTimeInZone(now, tz);
  return `Current time: ${info.iso} (${info.timeZone})`;
}

export interface TimeToolProviderOptions {
  getSessionTimeZone?: (sessionId: string) => string | null | undefined;
  now?: () => Date;
}

export class TimeToolProvider implements ToolProvider {
  readonly namespace = "time";
  private readonly opts: TimeToolProviderOptions;

  constructor(opts: TimeToolProviderOptions = {}) {
    this.opts = opts;
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    return [
      {
        name: "get_current_datetime",
        description:
          "Return the current local date, time, weekday, and UTC offset in the session's (or a specified IANA) time zone. Useful during long runs or for time-zone conversion.",
        inputSchema: {
          type: "object",
          properties: {
            timeZone: {
              type: "string",
              description:
                "Optional IANA time zone (e.g. 'Asia/Shanghai', 'America/New_York', 'UTC'). Defaults to the session or server time zone.",
            },
          },
        },
        isWrite: false,
        riskLevel: "low",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    if (toolName !== "get_current_datetime") {
      throw new NangoError("NOT_FOUND", `Unknown time tool: ${toolName}`);
    }
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const explicitTz = typeof input.timeZone === "string" ? input.timeZone.trim() : "";
    const sessionTz = !explicitTz ? this.opts.getSessionTimeZone?.(ctx.sessionId) : undefined;
    const now = this.opts.now?.() ?? new Date();
    return formatDateTimeInZone(now, explicitTz || sessionTz);
  }
}
