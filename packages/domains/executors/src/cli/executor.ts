// Local CLI subprocess Executor with generic streaming and Antigravity/Claude/Codex/Kimi presets.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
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
  isHostCliEnabled?: () => boolean;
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

// QUIRK: On Windows, Node spawn(shell: false) cannot execute .cmd/.bat shims (throws ENOENT).
// Resolve via PATH/PATHEXT and unwrap npm/pnpm Node shims or direct .exe wrappers without cmd.exe.
export function resolveWindowsCliCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  const pathVal = env.PATH ?? env.Path ?? "";
  const pathext = (env.PATHEXT ?? ".EXE;.COM;.CMD;.BAT")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const orderedExts = [
    ...pathext.filter((e) => e === ".exe" || e === ".com"),
    ...pathext.filter((e) => e !== ".exe" && e !== ".com"),
  ];

  const hasSep = command.includes("\\") || command.includes("/");
  const hasExt = Boolean(extname(command));
  const candidates: string[] = [];
  if (hasSep) {
    if (hasExt) candidates.push(command);
    else for (const ext of orderedExts) candidates.push(`${command}${ext}`);
  } else {
    const dirs = pathVal.split(";").filter(Boolean);
    for (const ext of hasExt ? [""] : orderedExts) {
      for (const dir of dirs) {
        candidates.push(join(dir, `${command}${ext}`));
      }
    }
  }

  const found = candidates.find((c) => existsSync(c));
  if (!found) return { command, args };

  const lowerExt = extname(found).toLowerCase();
  if (lowerExt !== ".cmd" && lowerExt !== ".bat") {
    return { command: found, args };
  }

  try {
    const content = readFileSync(found, "utf8");
    const shimDir = dirname(found);
    // Unwrap standard npm/pnpm Node.js shims: "%dp0%\node_modules\...\cli.js" %*
    const jsMatch = content.match(/"([^"\r\n]+?\.(?:c|m)?js)"/i);
    if (jsMatch?.[1]) {
      const rawScript = jsMatch[1].replace(/%~?dp0[\\/]?/gi, "");
      const scriptPath = isAbsolute(rawScript) ? rawScript : resolve(shimDir, rawScript);
      if (existsSync(scriptPath)) {
        return { command: process.execPath, args: [scriptPath, ...args] };
      }
    }
    // Unwrap simple .exe wrapper bats: "C:\...\tool.exe" [subcmd] %*
    const exeMatch = content.match(/"([^"\r\n]+?\.exe)"([^\r\n]*?)%\*/i);
    if (exeMatch?.[1]) {
      const rawExe = exeMatch[1].replace(/%~?dp0[\\/]?/gi, "");
      const exePath = isAbsolute(rawExe) ? rawExe : resolve(shimDir, rawExe);
      if (existsSync(exePath)) {
        const prefixArgs = (exeMatch[2] ?? "").trim().split(/\s+/).filter(Boolean);
        return { command: exePath, args: [...prefixArgs, ...args] };
      }
    }
  } catch {
    // Fall through to raw path.
  }
  return { command: found, args };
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
    if (resumeSessionId && preset === "codex" && !expanded.includes("resume")) {
      if (expanded[0] === "exec") {
        return ["exec", "resume", resumeSessionId, ...expanded.slice(1)];
      }
      return ["exec", "resume", resumeSessionId, ...expanded];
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
  toolCalls?: Array<{ toolCallId: string; toolName: string; args: unknown }>;
  toolResults?: Array<{ toolCallId: string; toolName: string; result: unknown; isError?: boolean }>;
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
            (out.toolCalls ??= []).push({
              toolCallId: String(b.id),
              toolName: String(b.name),
              args: b.input ?? {},
            });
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
            (out.toolResults ??= []).push({
              toolCallId: String(b.tool_use_id),
              toolName: "tool",
              result: b.content ?? "",
              isError: Boolean(b.is_error),
            });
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
    if (type === "item.started" && obj.item && typeof obj.item === "object") {
      const item = obj.item as Record<string, unknown>;
      if (item.type === "command_execution") {
        (out.toolCalls ??= []).push({
          toolCallId: String(item.id ?? createId("cmd")),
          toolName: "command_execution",
          args: { command: item.command ?? "" },
        });
      }
    } else if (type === "item.completed" && obj.item && typeof obj.item === "object") {
      const item = obj.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        out.textDelta = item.text;
      } else if (item.type === "reasoning" && typeof item.text === "string") {
        out.reasoningDelta = item.text;
      } else if (item.type === "command_execution") {
        const callId = String(item.id ?? createId("cmd"));
        (out.toolResults ??= []).push({
          toolCallId: callId,
          toolName: "command_execution",
          result: item.aggregated_output ?? item.command ?? "",
          isError: typeof item.exit_code === "number" && item.exit_code !== 0,
        });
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
    const eventName = String(obj.event ?? type);

    // Real Antigravity CLI (agy --output-format stream-json) emits { event: "step_update" | "result", ... }.
    if (eventName === "step_update" && obj.step_update && typeof obj.step_update === "object") {
      const su = obj.step_update as Record<string, unknown>;
      if (typeof su.conversation_id === "string" && su.conversation_id) {
        out.sessionId = su.conversation_id;
      }
      if (typeof su.text_delta === "string" && su.text_delta) {
        out.textDelta = su.text_delta;
      }
      const thinking = su.thinking_delta ?? su.reasoning_delta;
      if (typeof thinking === "string" && thinking) {
        out.reasoningDelta = thinking;
      }
      const u = su.usage as Record<string, unknown> | undefined;
      if (u) {
        const inputTokens = Number(u.input_tokens ?? 0);
        const outputTokens = Number(u.output_tokens ?? 0);
        const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens);
        if (totalTokens > 0) out.usage = { inputTokens, outputTokens, totalTokens };
      }
      return out;
    }

    if (eventName === "message" && obj.role === "assistant" && typeof obj.content === "string") {
      out.textDelta = obj.content;
    } else if (
      (eventName === "text_delta" || eventName === "content_delta") &&
      typeof (obj.delta ?? obj.text) === "string"
    ) {
      out.textDelta = String(obj.delta ?? obj.text);
    } else if (eventName === "tool_use" && obj.tool_name) {
      (out.toolCalls ??= []).push({
        toolCallId: String(obj.tool_id ?? createId("tc")),
        toolName: String(obj.tool_name),
        args: obj.parameters ?? {},
      });
    } else if (eventName === "tool_result" && obj.tool_id) {
      (out.toolResults ??= []).push({
        toolCallId: String(obj.tool_id),
        toolName: String(obj.tool_name ?? "tool"),
        result: obj.output ?? "",
        isError: obj.status === "error",
      });
    } else if (eventName === "result") {
      const resObj =
        obj.result && typeof obj.result === "object"
          ? (obj.result as Record<string, unknown>)
          : obj;
      if (typeof resObj.conversation_id === "string" && resObj.conversation_id) {
        out.sessionId = resObj.conversation_id;
      }
      const statusLower = String(resObj.status ?? "").toLowerCase();
      if (statusLower === "error" || statusLower === "failed" || resObj.error) {
        out.error = String(
          (resObj.error as { message?: string } | undefined)?.message ??
            resObj.error ??
            "CLI execution error",
        );
      } else if (typeof resObj.response === "string" && resObj.response) {
        out.finalText = resObj.response;
      }
      const stats = (resObj.stats ?? resObj.usage) as Record<string, unknown> | undefined;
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

    // SECURITY: Reuse host.shell.enabled gate so local CLI execution cannot bypass host policy.
    if (this.deps.isHostCliEnabled && !this.deps.isHostCliEnabled()) {
      throw new NangoError(
        "POLICY_DENIED",
        "Local CLI execution is disabled (enable host.shell.enabled in Settings).",
      );
    }

    const preset: CliPreset = endpointCfg.cliPreset ?? "generic";
    const cwd = ctx.workingDir ?? endpointCfg.workingDir ?? this.deps.defaultWorkingDir;
    if (!cwd) {
      throw new NangoError("INVALID_STATE", "No working directory configured for CLI execution");
    }
    // SECURITY: Enforce Layer 1 hard blocked paths (dataDir, .ssh, etc.) while honoring
    // the human-configured endpoint/session workingDir as an authorized project root.
    const pathDecision = ctx.security.evaluateToolCall({
      toolName: "cli_executor",
      args: { cwd },
      agentId: ctx.agentId,
      unattended: ctx.unattended,
      workingDir: cwd,
      isWrite: false,
    });
    if (pathDecision.action === "deny") {
      throw new NangoError("POLICY_DENIED", pathDecision.reason);
    }

    if (signal.aborted) return;

    const redact = this.deps.redact ?? ((s: string) => s);
    const prevSessionRef =
      ctx.task.parentTaskId === null
        ? (this.deps.getLastSessionExternalRef?.(ctx.sessionId, ctx.agentId) ?? null)
        : null;
    const rawArgs = buildCliArgs(
      preset,
      endpointCfg.args,
      { goal: ctx.task.goal, sessionId: ctx.sessionId, workingDir: cwd },
      prevSessionRef?.contextId,
    );
    const safeEnv = buildSafeCliEnv();
    const resolved =
      process.platform === "win32"
        ? resolveWindowsCliCommand(endpointCfg.command.trim(), rawArgs, safeEnv)
        : { command: endpointCfg.command.trim(), args: rawArgs };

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

    const child = spawn(resolved.command, resolved.args, {
      cwd,
      env: safeEnv,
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

    const exitPromise = new Promise<{ code: number | null; error?: Error }>((done) => {
      child.once("error", (err) => done({ code: null, error: err }));
      child.once("close", (code) => done({ code }));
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

    const seenToolCalls = new Set<string>();
    const processJsonlLine = (line: string, isTrailing: boolean): CanonicalEvent[] => {
      const emitted: CanonicalEvent[] = [];
      let obj: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>;
      } catch {
        if (!isTrailing) {
          const delta = redact(`${line}\n`);
          accumulated += delta;
          emitted.push(makeEvent("text.delta", { delta }));
        }
        return emitted;
      }
      if (!obj) return emitted;

      const parsed = parseJsonlEvent(preset, obj);
      if (parsed.sessionId) recordSession(parsed.sessionId);
      if (parsed.reasoningDelta) {
        const delta = redact(parsed.reasoningDelta);
        reasoningText += delta;
        emitted.push(makeEvent("reasoning.delta", { delta }, obj));
      }
      if (parsed.textDelta) {
        const delta = redact(parsed.textDelta);
        accumulated += delta;
        emitted.push(makeEvent("text.delta", { delta }, obj));
      } else if (parsed.finalText && !accumulated) {
        const delta = redact(parsed.finalText);
        accumulated = delta;
        emitted.push(makeEvent("text.delta", { delta }, obj));
      }
      for (const tc of parsed.toolCalls ?? []) {
        seenToolCalls.add(tc.toolCallId);
        emitted.push(makeEvent("tool.call", tc, obj));
      }
      for (const tr of parsed.toolResults ?? []) {
        if (!seenToolCalls.has(tr.toolCallId)) {
          seenToolCalls.add(tr.toolCallId);
          emitted.push(
            makeEvent("tool.call", { toolCallId: tr.toolCallId, toolName: tr.toolName, args: {} }),
          );
        }
        emitted.push(
          makeEvent(
            "tool.result",
            {
              toolCallId: tr.toolCallId,
              toolName: tr.toolName,
              ok: tr.isError !== true,
              result: typeof tr.result === "string" ? redact(tr.result) : tr.result,
            },
            obj,
          ),
        );
      }
      if (parsed.usage) usage = parsed.usage;
      if (parsed.error) streamError = redact(parsed.error);
      return emitted;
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
            for (const ev of processJsonlLine(line, false)) yield ev;
          }
        }
        if (preset !== "generic" && lineBuf.trim()) {
          for (const ev of processJsonlLine(lineBuf.trim(), true)) yield ev;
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
