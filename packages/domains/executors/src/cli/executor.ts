// Local CLI subprocess Executor with generic streaming and Antigravity/Claude/Codex/Kimi presets.
import { spawn, type ChildProcess } from "node:child_process";
import {
  NangoError,
  createId,
  parseExternalAgentKey,
  type CanonicalEvent,
  type CliPreset,
  type Executor,
  type ExternalEndpointConfig,
  type ExternalRunRef,
  type RunContext,
  type TokenUsage,
} from "@nango/shared";

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
  "LANG",
  "LC_ALL",
  "TERM",
  "SHELL",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

export interface CliExecutorDeps {
  getEndpoint: (endpointId: string) => ExternalEndpointConfig | undefined;
  getLastSessionExternalRef?: (sessionId: string, agentId: string) => ExternalRunRef | null;
  defaultWorkingDir?: string;
  redact?: (text: string) => string;
}

// SECURITY: Strip daemon secrets and nesting markers; keep only baseline OS/toolchain env vars.
export function buildSafeCliEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (SAFE_ENV_KEYS.has(k) || SAFE_ENV_KEYS.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  return out;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      const timer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, 2000);
      timer.unref();
    }
  } catch {
    // Process already exited.
  }
}

function buildCliArgs(
  preset: CliPreset,
  configuredArgs: readonly string[] | undefined,
  vars: { goal: string; sessionId: string; workingDir: string },
  resumeSessionId?: string,
): string[] {
  const substitute = (arr: readonly string[]) =>
    arr.map((a) =>
      a
        .replaceAll("{{goal}}", vars.goal)
        .replaceAll("{{sessionId}}", vars.sessionId)
        .replaceAll("{{workingDir}}", vars.workingDir),
    );

  if (configuredArgs && configuredArgs.length > 0) {
    const expanded = substitute(configuredArgs);
    if (resumeSessionId && preset === "antigravity" && !expanded.includes("--conversation")) {
      return [...expanded, "--conversation", resumeSessionId];
    }
    if (resumeSessionId && preset === "claude" && !expanded.includes("--resume")) {
      return [...expanded, "--resume", resumeSessionId];
    }
    if (resumeSessionId && preset === "kimi" && !expanded.includes("--session")) {
      return [...expanded, "--session", resumeSessionId];
    }
    return expanded;
  }

  if (preset === "antigravity") {
    return [
      ...(resumeSessionId ? ["--conversation", resumeSessionId] : []),
      "-p",
      vars.goal,
      "--output-format",
      "stream-json",
    ];
  }
  if (preset === "claude") {
    return [
      ...(resumeSessionId ? ["--resume", resumeSessionId] : []),
      "-p",
      vars.goal,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
  }
  if (preset === "codex") {
    return resumeSessionId
      ? ["exec", "resume", resumeSessionId, "--json", vars.goal]
      : ["exec", "--json", vars.goal];
  }
  if (preset === "kimi") {
    return [
      ...(resumeSessionId ? ["--session", resumeSessionId] : []),
      "-p",
      vars.goal,
      "--output-format",
      "stream-json",
    ];
  }
  return [vars.goal];
}

interface ParsedJsonlOutcome {
  textDelta?: string;
  reasoningDelta?: string;
  toolCall?: { toolCallId: string; toolName: string; args: unknown };
  toolResult?: { toolCallId: string; toolName: string; result: unknown; isError?: boolean };
  sessionId?: string;
  usage?: TokenUsage;
  error?: string;
  finalText?: string;
}

function parseJsonlEvent(preset: CliPreset, obj: Record<string, unknown>): ParsedJsonlOutcome {
  const out: ParsedJsonlOutcome = {};
  const type = String(obj.type ?? "");

  if (typeof obj.conversation_id === "string" && obj.conversation_id) {
    out.sessionId = obj.conversation_id;
  }
  if (typeof obj.session_id === "string" && obj.session_id) out.sessionId = obj.session_id;
  if (typeof obj.thread_id === "string" && obj.thread_id) out.sessionId = obj.thread_id;

  if (preset === "claude") {
    if (type === "stream_event" && obj.event && typeof obj.event === "object") {
      const ev = obj.event as Record<string, unknown>;
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (ev.type === "content_block_delta" && delta) {
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          out.textDelta = delta.text;
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          out.reasoningDelta = delta.thinking;
        }
      }
    } else if (type === "assistant" && obj.message && typeof obj.message === "object") {
      const content = (obj.message as { content?: unknown[] }).content;
      if (Array.isArray(content)) {
        for (const blk of content) {
          const b = blk as Record<string, unknown>;
          if (b.type === "tool_use" && b.id && b.name) {
            out.toolCall = {
              toolCallId: String(b.id),
              toolName: String(b.name),
              args: b.input ?? {},
            };
          } else if (b.type === "text" && typeof b.text === "string") {
            out.finalText = (out.finalText ?? "") + b.text;
          }
        }
      }
    } else if (type === "user" && obj.message && typeof obj.message === "object") {
      const content = (obj.message as { content?: unknown[] }).content;
      if (Array.isArray(content)) {
        for (const blk of content) {
          const b = blk as Record<string, unknown>;
          if (b.type === "tool_result" && b.tool_use_id) {
            out.toolResult = {
              toolCallId: String(b.tool_use_id),
              toolName: "tool",
              result: b.content ?? "",
              isError: Boolean(b.is_error),
            };
          }
        }
      }
    } else if (type === "result") {
      if (obj.is_error === true) {
        out.error = String(obj.result ?? obj.error ?? "Claude CLI reported an error");
      } else if (typeof obj.result === "string" && obj.result) {
        out.finalText = obj.result;
      }
      const u = obj.usage as Record<string, unknown> | undefined;
      if (u) {
        const inputTokens = Number(u.input_tokens ?? 0);
        const outputTokens = Number(u.output_tokens ?? 0);
        if (inputTokens + outputTokens > 0) {
          out.usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
        }
      }
    }
    return out;
  }

  if (preset === "codex") {
    if (type === "item.completed" && obj.item && typeof obj.item === "object") {
      const item = obj.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        out.textDelta = item.text;
      } else if (item.type === "reasoning" && typeof item.text === "string") {
        out.reasoningDelta = item.text;
      } else if (item.type === "command_execution") {
        const callId = String(item.id ?? createId("cmd"));
        out.toolResult = {
          toolCallId: callId,
          toolName: "command_execution",
          result: item.aggregated_output ?? item.command ?? "",
          isError: typeof item.exit_code === "number" && item.exit_code !== 0,
        };
      }
    } else if (type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
      const u = obj.usage as Record<string, unknown>;
      const inputTokens = Number(u.input_tokens ?? 0);
      const outputTokens = Number(u.output_tokens ?? 0);
      if (inputTokens + outputTokens > 0) {
        out.usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
      }
    } else if (type === "error" || type === "turn.failed") {
      out.error = String(
        obj.message ??
          (obj.error as { message?: string } | undefined)?.message ??
          "Codex CLI error",
      );
    }
    return out;
  }

  if (preset === "antigravity" || preset === "kimi") {
    if (type === "message" && obj.role === "assistant" && typeof obj.content === "string") {
      out.textDelta = obj.content;
    } else if (
      (type === "text_delta" || type === "content_delta") &&
      typeof (obj.delta ?? obj.text) === "string"
    ) {
      out.textDelta = String(obj.delta ?? obj.text);
    } else if (type === "tool_use" && obj.tool_name) {
      out.toolCall = {
        toolCallId: String(obj.tool_id ?? createId("tc")),
        toolName: String(obj.tool_name),
        args: obj.parameters ?? {},
      };
    } else if (type === "tool_result" && obj.tool_id) {
      out.toolResult = {
        toolCallId: String(obj.tool_id),
        toolName: String(obj.tool_name ?? "tool"),
        result: obj.output ?? "",
        isError: obj.status === "error",
      };
    } else if (type === "result") {
      if (obj.status === "error" || obj.error) {
        out.error = String(
          (obj.error as { message?: string } | undefined)?.message ??
            obj.error ??
            "CLI execution error",
        );
      } else if (typeof obj.response === "string" && obj.response) {
        out.finalText = obj.response;
      }
      const stats = (obj.stats ?? obj.usage) as Record<string, unknown> | undefined;
      if (stats) {
        const inputTokens = Number(stats.input_tokens ?? 0);
        const outputTokens = Number(stats.output_tokens ?? 0);
        const totalTokens = Number(stats.total_tokens ?? inputTokens + outputTokens);
        if (totalTokens > 0) out.usage = { inputTokens, outputTokens, totalTokens };
      }
    }
    return out;
  }

  return out;
}

export class CliExecutor implements Executor {
  readonly kind = "cli";
  private readonly deps: CliExecutorDeps;
  private readonly activeChildren = new Map<string, ChildProcess>();

  constructor(deps: CliExecutorDeps) {
    this.deps = deps;
  }

  async *start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const parsedKey = parseExternalAgentKey(ctx.agentId);
    if (!parsedKey) {
      throw new NangoError("INVALID_STATE", `Invalid CLI agent key: '${ctx.agentId}'`);
    }
    const endpointCfg = this.deps.getEndpoint(parsedKey.endpointId);
    if (!endpointCfg || !endpointCfg.enabled || !endpointCfg.command?.trim()) {
      throw new NangoError("NOT_FOUND", `CLI endpoint '${parsedKey.endpointId}' unavailable`);
    }

    const preset: CliPreset = endpointCfg.cliPreset ?? "generic";
    const cwd = ctx.workingDir ?? this.deps.defaultWorkingDir ?? process.cwd();
    const redact = this.deps.redact ?? ((s: string) => s);
    const prevSessionRef =
      ctx.task.parentTaskId === null
        ? (this.deps.getLastSessionExternalRef?.(ctx.sessionId, ctx.agentId) ?? null)
        : null;
    const args = buildCliArgs(
      preset,
      endpointCfg.args,
      { goal: ctx.task.goal, sessionId: ctx.sessionId, workingDir: cwd },
      prevSessionRef?.contextId,
    );

    let seq = 1;
    const makeEvent = <T extends CanonicalEvent["type"]>(
      type: T,
      payload: Extract<CanonicalEvent, { type: T }>["payload"],
      raw?: unknown,
    ): CanonicalEvent =>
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

    yield makeEvent("run.started", {
      executorKind: this.kind,
      agentId: ctx.agentId,
      attemptNo: ctx.run.attemptNo,
    });

    const child = spawn(endpointCfg.command.trim(), args, {
      cwd,
      env: buildSafeCliEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.activeChildren.set(ctx.run.id, child);

    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, endpointCfg.syncTimeoutSec * 1000);
    timeoutTimer.unref();

    const onAbort = () => killProcessTree(child);
    signal.addEventListener("abort", onAbort, { once: true });

    let stderrBuf = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderrBuf.length < 8192) stderrBuf += chunk;
    });

    const exitPromise = new Promise<{ code: number | null; error?: Error }>((resolve) => {
      child.once("error", (err) => resolve({ code: null, error: err }));
      child.once("close", (code) => resolve({ code }));
    });

    let accumulated = "";
    let reasoningText = "";
    let usage: TokenUsage | undefined;
    let streamError: string | undefined;
    let savedSessionId: string | undefined = prevSessionRef?.contextId;

    const recordSession = (sid: string) => {
      if (sid === savedSessionId) return;
      savedSessionId = sid;
      ctx.setExternalRef?.({
        kind: "cli",
        remoteTaskId: sid,
        endpoint: `cli://${endpointCfg.command!.trim()}`,
        contextId: sid,
      });
    };

    try {
      if (child.stdout) {
        child.stdout.setEncoding("utf8");
        let lineBuf = "";
        for await (const chunk of child.stdout) {
          if (preset === "generic") {
            const delta = redact(String(chunk));
            if (delta) {
              accumulated += delta;
              yield makeEvent("text.delta", { delta });
            }
            continue;
          }

          lineBuf += String(chunk);
          let nl = lineBuf.indexOf("\n");
          while (nl !== -1) {
            const line = lineBuf.slice(0, nl).trim();
            lineBuf = lineBuf.slice(nl + 1);
            nl = lineBuf.indexOf("\n");
            if (!line) continue;

            let obj: Record<string, unknown> | null = null;
            try {
              const parsed = JSON.parse(line);
              if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>;
            } catch {
              const delta = redact(`${line}\n`);
              accumulated += delta;
              yield makeEvent("text.delta", { delta });
              continue;
            }
            if (!obj) continue;

            const parsed = parseJsonlEvent(preset, obj);
            if (parsed.sessionId) recordSession(parsed.sessionId);
            if (parsed.reasoningDelta) {
              const delta = redact(parsed.reasoningDelta);
              reasoningText += delta;
              yield makeEvent("reasoning.delta", { delta }, obj);
            }
            if (parsed.textDelta) {
              const delta = redact(parsed.textDelta);
              accumulated += delta;
              yield makeEvent("text.delta", { delta }, obj);
            } else if (parsed.finalText && !accumulated) {
              const delta = redact(parsed.finalText);
              accumulated = delta;
              yield makeEvent("text.delta", { delta }, obj);
            }
            if (parsed.toolCall) {
              yield makeEvent("tool.call", parsed.toolCall, obj);
            }
            if (parsed.toolResult) {
              yield makeEvent(
                "tool.result",
                {
                  ...parsed.toolResult,
                  result:
                    typeof parsed.toolResult.result === "string"
                      ? redact(parsed.toolResult.result)
                      : parsed.toolResult.result,
                },
                obj,
              );
            }
            if (parsed.usage) usage = parsed.usage;
            if (parsed.error) streamError = redact(parsed.error);
          }
        }
        if (preset !== "generic" && lineBuf.trim()) {
          try {
            const obj = JSON.parse(lineBuf.trim()) as Record<string, unknown>;
            const parsed = parseJsonlEvent(preset, obj);
            if (parsed.sessionId) recordSession(parsed.sessionId);
            if (parsed.finalText && !accumulated) {
              const delta = redact(parsed.finalText);
              accumulated = delta;
              yield makeEvent("text.delta", { delta }, obj);
            }
            if (parsed.usage) usage = parsed.usage;
            if (parsed.error) streamError = redact(parsed.error);
          } catch {
            // Ignore incomplete trailing line.
          }
        }
      }

      const exit = await exitPromise;
      if (exit.error) {
        throw new Error(`Failed to spawn CLI '${endpointCfg.command}': ${exit.error.message}`);
      }
      if (timedOut) {
        throw new Error(`CLI command timed out after ${endpointCfg.syncTimeoutSec}s`);
      }
      if (signal.aborted) {
        return;
      }
      if (streamError) {
        throw new Error(streamError);
      }
      if (exit.code !== 0) {
        const diag = redact(stderrBuf.trim()).slice(0, 600);
        throw new Error(`CLI exited with code ${exit.code}${diag ? `: ${diag}` : ""}`);
      }

      if (reasoningText) {
        yield makeEvent("reasoning.message", { text: reasoningText });
      }
      if (accumulated) {
        yield makeEvent("text.message", { role: "assistant", text: accumulated });
      }
      yield makeEvent("run.finished", {
        status: "completed",
        ...(accumulated ? { summary: accumulated.slice(0, 400) } : {}),
        ...(usage ? { usage } : {}),
      });
    } finally {
      clearTimeout(timeoutTimer);
      signal.removeEventListener("abort", onAbort);
      this.activeChildren.delete(ctx.run.id);
    }
  }

  async cancel(runId: string): Promise<void> {
    const child = this.activeChildren.get(runId);
    if (child) killProcessTree(child);
  }
}
