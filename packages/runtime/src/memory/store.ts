// File-first cross-session MemoryStore: USER.md (per-user) & MEMORY.md (shared/per-agent) with frozen snapshots.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isWithinRoot } from "@nango/kernel";
import { DEFAULT_USER_ID, NangoError } from "@nango/shared";

export type MemoryTarget = "user" | "memory";
export type MemoryScope = "shared" | "per_agent";

export const USER_MEMORY_BUDGET_CHARS = 2_000;
export const SHARED_MEMORY_BUDGET_CHARS = 4_000;
const MAX_FROZEN_SNAPSHOTS = 200;

const CONTROL_TAG_RE =
  /<\/?(?:system-reminder|system|assistant|user|\|im_start\||\|im_end\|)[^>]*>/i;
const SECRET_PATTERN_RE =
  /(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export interface MemoryContext {
  userId?: string;
  agentId?: string;
  scope?: MemoryScope;
}

export interface MemoryFileState {
  target: MemoryTarget;
  relPath: string;
  content: string;
  chars: number;
  budget: number;
  entries: string[];
}

export interface MemoryMutationResult {
  ok: boolean;
  error?: string;
  target: MemoryTarget;
  currentChars: number;
  budgetLimit: number;
  entries?: string[];
  message?: string;
}

function sanitizeSegment(raw: string | undefined, fallback: string): string {
  const clean = (raw ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!clean || clean === "." || clean === "..") return fallback;
  return clean.slice(0, 80);
}

function splitEntries(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export class MemoryStore {
  readonly spaceDir: string;
  private readonly getActiveSecrets?: () => readonly string[];
  private readonly frozenSnapshots = new Map<string, string>();

  constructor(spaceDir: string, getActiveSecrets?: () => readonly string[]) {
    this.spaceDir = spaceDir;
    this.getActiveSecrets = getActiveSecrets;
  }

  private resolveTarget(
    target: MemoryTarget,
    ctx: MemoryContext,
  ): { absPath: string; relPath: string; budget: number } {
    if (target === "user") {
      const safeUser = sanitizeSegment(ctx.userId, DEFAULT_USER_ID);
      const relPath = `users/${safeUser}/USER.md`;
      const absPath = join(this.spaceDir, "users", safeUser, "USER.md");
      if (!isWithinRoot(this.spaceDir, absPath)) {
        throw new NangoError("POLICY_DENIED", "Memory path escapes workspace root.");
      }
      return { absPath, relPath, budget: USER_MEMORY_BUDGET_CHARS };
    }
    if (ctx.scope === "per_agent" && ctx.agentId) {
      const safeAgent = sanitizeSegment(ctx.agentId, "default");
      const relPath = `memory/agents/${safeAgent}.md`;
      const absPath = join(this.spaceDir, "memory", "agents", `${safeAgent}.md`);
      if (!isWithinRoot(this.spaceDir, absPath)) {
        throw new NangoError("POLICY_DENIED", "Memory path escapes workspace root.");
      }
      return { absPath, relPath, budget: SHARED_MEMORY_BUDGET_CHARS };
    }
    const relPath = "memory/MEMORY.md";
    const absPath = join(this.spaceDir, "memory", "MEMORY.md");
    return { absPath, relPath, budget: SHARED_MEMORY_BUDGET_CHARS };
  }

  // SECURITY: Reject plaintext secrets and prompt-injection control tags before persisting to Markdown.
  private assertSafeContent(content: string): void {
    if (CONTROL_TAG_RE.test(content)) {
      throw new NangoError(
        "POLICY_DENIED",
        "Memory content contains forbidden prompt-control tags.",
      );
    }
    if (SECRET_PATTERN_RE.test(content)) {
      throw new NangoError(
        "POLICY_DENIED",
        "Memory content appears to contain a secret key or credential.",
      );
    }
    const secrets = this.getActiveSecrets?.() ?? [];
    for (const s of secrets) {
      if (s.length >= 6 && content.includes(s)) {
        throw new NangoError(
          "POLICY_DENIED",
          "Memory content contains an active vault secret and cannot be stored.",
        );
      }
    }
  }

  private writeAtomic(absPath: string, content: string): void {
    mkdirSync(dirname(absPath), { recursive: true });
    const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, absPath);
  }

  read(target: MemoryTarget, ctx: MemoryContext = {}): MemoryFileState {
    const { absPath, relPath, budget } = this.resolveTarget(target, ctx);
    const content = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
    return {
      target,
      relPath,
      content,
      chars: content.length,
      budget,
      entries: splitEntries(content),
    };
  }

  saveRaw(target: MemoryTarget, rawContent: string, ctx: MemoryContext = {}): MemoryFileState {
    const { absPath, relPath, budget } = this.resolveTarget(target, ctx);
    const normalized = rawContent.replace(/\r\n/g, "\n").trimEnd();
    const content = normalized.length > 0 ? `${normalized}\n` : "";
    this.assertSafeContent(content);
    if (content.length > budget) {
      throw new NangoError(
        "INVALID_STATE",
        `Memory '${relPath}' exceeds ${budget} character budget (${content.length} chars).`,
      );
    }
    this.writeAtomic(absPath, content);
    return {
      target,
      relPath,
      content,
      chars: content.length,
      budget,
      entries: splitEntries(content),
    };
  }

  add(target: MemoryTarget, rawEntry: string, ctx: MemoryContext = {}): MemoryMutationResult {
    const entry = rawEntry.trim();
    if (!entry) {
      throw new NangoError("INVALID_STATE", "Memory entry content cannot be empty.");
    }
    this.assertSafeContent(entry);
    const state = this.read(target, ctx);
    const line = entry.startsWith("- ") ? entry : `- ${entry}`;
    if (state.entries.includes(line) || state.entries.includes(entry)) {
      return {
        ok: true,
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        message: "Entry already exists in memory.",
      };
    }
    const next = state.content.trimEnd() ? `${state.content.trimEnd()}\n${line}\n` : `${line}\n`;
    if (next.length > state.budget) {
      return {
        ok: false,
        error: "MEMORY_BUDGET_EXCEEDED",
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        entries: state.entries,
        message: `Adding this entry (${next.length} chars) exceeds the ${state.budget}-char budget. Replace or remove stale entries first.`,
      };
    }
    const { absPath } = this.resolveTarget(target, ctx);
    this.writeAtomic(absPath, next);
    return {
      ok: true,
      target,
      currentChars: next.length,
      budgetLimit: state.budget,
      message: "Added entry to memory.",
    };
  }

  replace(
    target: MemoryTarget,
    oldText: string,
    newContent: string,
    ctx: MemoryContext = {},
  ): MemoryMutationResult {
    const needle = oldText.trim();
    const replacement = newContent.trim();
    if (!needle || !replacement) {
      throw new NangoError("INVALID_STATE", "old_text and new_content are required for replace.");
    }
    this.assertSafeContent(replacement);
    const state = this.read(target, ctx);
    const matches = state.content.split(needle).length - 1;
    if (matches === 0) {
      return {
        ok: false,
        error: "MEMORY_MATCH_NOT_FOUND",
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        entries: state.entries,
        message: `Substring '${needle}' not found in memory.`,
      };
    }
    if (matches > 1) {
      return {
        ok: false,
        error: "MEMORY_MATCH_AMBIGUOUS",
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        entries: state.entries,
        message: `Substring '${needle}' matched ${matches} places; provide a more specific old_text.`,
      };
    }
    const next = state.content.replace(needle, replacement);
    if (next.length > state.budget) {
      return {
        ok: false,
        error: "MEMORY_BUDGET_EXCEEDED",
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        entries: state.entries,
        message: `Replacement (${next.length} chars) exceeds the ${state.budget}-char budget.`,
      };
    }
    const { absPath } = this.resolveTarget(target, ctx);
    this.writeAtomic(absPath, next);
    return {
      ok: true,
      target,
      currentChars: next.length,
      budgetLimit: state.budget,
      message: "Replaced memory entry.",
    };
  }

  remove(target: MemoryTarget, oldText: string, ctx: MemoryContext = {}): MemoryMutationResult {
    const needle = oldText.trim();
    if (!needle) {
      throw new NangoError("INVALID_STATE", "old_text is required for remove.");
    }
    const state = this.read(target, ctx);
    const lines = state.content.split(/\r?\n/);
    const matchingIdx = lines
      .map((line, i) => (line.includes(needle) ? i : -1))
      .filter((i) => i >= 0);
    if (matchingIdx.length === 0) {
      return {
        ok: false,
        error: "MEMORY_MATCH_NOT_FOUND",
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        entries: state.entries,
        message: `No line matching '${needle}' found in memory.`,
      };
    }
    if (matchingIdx.length > 1) {
      return {
        ok: false,
        error: "MEMORY_MATCH_AMBIGUOUS",
        target,
        currentChars: state.chars,
        budgetLimit: state.budget,
        entries: state.entries,
        message: `Substring '${needle}' matched ${matchingIdx.length} lines; provide a more specific old_text.`,
      };
    }
    lines.splice(matchingIdx[0]!, 1);
    const body = lines
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0)
      .join("\n");
    const next = body ? `${body}\n` : "";
    const { absPath } = this.resolveTarget(target, ctx);
    this.writeAtomic(absPath, next);
    return {
      ok: true,
      target,
      currentChars: next.length,
      budgetLimit: state.budget,
      message: "Removed memory entry.",
    };
  }

  // CONTRACT: Load disk memory once per session and freeze it so mid-session writes never bust LLM Prompt Cache.
  getFrozenSnapshot(sessionId: string, ctx: MemoryContext): string | undefined {
    const safeUser = sanitizeSegment(ctx.userId, DEFAULT_USER_ID);
    const scopeKey = ctx.scope === "per_agent" ? `agent:${ctx.agentId ?? "default"}` : "shared";
    const cacheKey = `${sessionId}:${safeUser}:${scopeKey}`;
    const cached = this.frozenSnapshots.get(cacheKey);
    if (cached !== undefined) return cached || undefined;

    const userState = this.read("user", ctx);
    const memState = this.read("memory", ctx);
    const sections: string[] = [];
    if (userState.content.trim()) {
      sections.push(`### User Profile (${userState.relPath})\n${userState.content.trim()}`);
    }
    if (memState.content.trim()) {
      sections.push(`### Agent Memory (${memState.relPath})\n${memState.content.trim()}`);
    }
    const snapshot =
      sections.length > 0
        ? `## Cross-Session Memory (Frozen Snapshot)\n${sections.join("\n\n")}`
        : "";

    if (this.frozenSnapshots.size >= MAX_FROZEN_SNAPSHOTS) {
      const oldest = this.frozenSnapshots.keys().next().value;
      if (oldest) this.frozenSnapshots.delete(oldest);
    }
    this.frozenSnapshots.set(cacheKey, snapshot);
    return snapshot || undefined;
  }
}
