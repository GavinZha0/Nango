// Cache-friendly prompt composition separating stable system prefix from dynamic turn context (I-5).

export interface ComposePromptInput {
  // Stable across turns (hits provider prompt cache): agent prompt, frozen memory, catalogs, user name, handoff.
  staticParts: Array<string | undefined | null>;
  // Dynamic per-turn observations (workspace editor context, compaction digest) injected as turn messages, NOT system.
  turnParts?: Array<string | undefined | null>;
}

export interface ComposedPrompt {
  system?: string;
  turnContext?: string;
}

export function composePrompt(input: ComposePromptInput): ComposedPrompt {
  const stable = input.staticParts
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter((p) => p.length > 0);
  const dynamic = (input.turnParts ?? [])
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter((p) => p.length > 0);

  return {
    ...(stable.length > 0 ? { system: stable.join("\n\n") } : {}),
    ...(dynamic.length > 0 ? { turnContext: dynamic.join("\n\n") } : {}),
  };
}
