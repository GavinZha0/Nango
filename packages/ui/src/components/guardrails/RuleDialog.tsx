import { useRef, useState } from "react";
import { AlertTriangle, FlaskConical, X } from "lucide-react";
import type {
  PrivacyPresetId,
  PrivacyPresetSpec,
  PrivacyRuleConfig,
  PrivacyScope,
} from "@nango/shared";
import { api, type PrivacyTestResultDto } from "../../lib/api";

type RuleSource = "preset" | "regex" | "keywords";

interface RuleDialogProps {
  open: boolean;
  initialRule: PrivacyRuleConfig | null;
  defaultScope: PrivacyScope;
  presets: readonly PrivacyPresetSpec[];
  existingIds: ReadonlySet<string>;
  onCancel: () => void;
  onSave: (rule: PrivacyRuleConfig) => void;
}

function slugifyRuleId(name: string, existing: ReadonlySet<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "rule";
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

function parseKeywords(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\r\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function RuleDialog({
  open,
  initialRule,
  defaultScope,
  presets,
  existingIds,
  onCancel,
  onSave,
}: RuleDialogProps) {
  const initialSource: RuleSource = initialRule?.preset
    ? "preset"
    : initialRule?.keywords?.length
      ? "keywords"
      : initialRule?.pattern
        ? "regex"
        : "preset";

  const [name, setName] = useState(initialRule?.name ?? "");
  const [source, setSource] = useState<RuleSource>(initialSource);
  const [preset, setPreset] = useState<PrivacyPresetId>(
    initialRule?.preset ?? presets[0]?.id ?? "cn_mobile",
  );
  const [pattern, setPattern] = useState(initialRule?.pattern ?? "");
  const [keywordsText, setKeywordsText] = useState((initialRule?.keywords ?? []).join(", "));
  const [scopes, setScopes] = useState<PrivacyScope[]>(
    initialRule?.scopes.length ? [...initialRule.scopes] : [defaultScope],
  );
  const [action, setAction] = useState<"mask" | "block">(initialRule?.action ?? "mask");
  const [replacement, setReplacement] = useState(initialRule?.replacement ?? "");
  const [maxMatchLength, setMaxMatchLength] = useState(String(initialRule?.maxMatchLength ?? 64));

  const [missing, setMissing] = useState<Set<string>>(new Set());
  const [serverError, setServerError] = useState<string | null>(null);

  const [sampleText, setSampleText] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<PrivacyTestResultDto | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const patternRef = useRef<HTMLInputElement>(null);
  const keywordsRef = useRef<HTMLTextAreaElement>(null);

  if (!open) return null;

  const isInputOnly = scopes.length === 1 && scopes[0] === "input";
  const hasToolResultScope = scopes.includes("tool_result");

  const toggleScope = (scope: PrivacyScope) => {
    setScopes((prev) => {
      const next = prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope];
      if (next.some((s) => s !== "input")) {
        setAction("mask");
      }
      return next;
    });
    setMissing((prev) => {
      const next = new Set(prev);
      next.delete("scopes");
      return next;
    });
  };

  const buildCandidateRule = (): PrivacyRuleConfig | null => {
    const nextMissing = new Set<string>();
    if (!name.trim()) nextMissing.add("name");
    if (source === "regex" && !pattern.trim()) nextMissing.add("pattern");
    if (source === "keywords" && parseKeywords(keywordsText).length === 0) {
      nextMissing.add("keywords");
    }
    if (scopes.length === 0) nextMissing.add("scopes");

    setMissing(nextMissing);
    if (nextMissing.size > 0) {
      if (nextMissing.has("name")) nameRef.current?.focus();
      else if (nextMissing.has("pattern")) patternRef.current?.focus();
      else if (nextMissing.has("keywords")) keywordsRef.current?.focus();
      return null;
    }

    const parsedMax = Number(maxMatchLength);
    const boundedMax = Number.isFinite(parsedMax)
      ? Math.max(1, Math.min(256, Math.floor(parsedMax)))
      : 64;

    const id = initialRule?.id ?? slugifyRuleId(name.trim(), existingIds);
    return {
      id,
      name: name.trim(),
      ...(source === "preset" ? { preset } : {}),
      ...(source === "regex" ? { pattern: pattern.trim() } : {}),
      ...(source === "keywords" ? { keywords: parseKeywords(keywordsText) } : {}),
      scopes,
      action: isInputOnly ? action : "mask",
      ...(replacement.trim() ? { replacement: replacement.trim() } : {}),
      maxMatchLength: boundedMax,
      enabled: initialRule?.enabled ?? true,
    };
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    const rule = buildCandidateRule();
    if (!rule) return;
    onSave(rule);
  };

  const handleTest = async () => {
    setServerError(null);
    setTestResult(null);
    const rule = buildCandidateRule();
    if (!rule) return;
    setTesting(true);
    try {
      const res = await api.testPrivacyRules({ sampleText, rule });
      setTestResult(res);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const errRing = "border-destructive ring-1 ring-destructive/40";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-xl border border-border bg-card shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h3 className="text-sm font-semibold text-foreground">
            {initialRule ? "Edit Privacy Rule" : "Add Privacy Rule"}
          </h3>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex-1 overflow-y-auto p-5 space-y-4 text-xs"
        >
          {serverError && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {serverError}
            </div>
          )}

          <div className="space-y-1">
            <label className="block font-medium text-foreground">
              Name<span className="ml-0.5 text-destructive">*</span>
            </label>
            <input
              ref={nameRef}
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setMissing((prev) => {
                  const next = new Set(prev);
                  next.delete("name");
                  return next;
                });
              }}
              placeholder="e.g. Mainland China Mobile"
              className={`h-8 w-full rounded-md border bg-background px-2.5 text-xs ${
                missing.has("name") ? errRing : "border-border"
              }`}
            />
          </div>

          <div className="space-y-1">
            <label className="block font-medium text-foreground">
              Source<span className="ml-0.5 text-destructive">*</span>
            </label>
            <div className="grid grid-cols-3 gap-1 rounded-md border border-border bg-muted/40 p-1">
              {(["preset", "regex", "keywords"] as const).map((src) => (
                <button
                  key={src}
                  type="button"
                  onClick={() => setSource(src)}
                  className={`rounded py-1 text-xs font-medium capitalize transition ${
                    source === src
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {src}
                </button>
              ))}
            </div>
          </div>

          {source === "preset" && (
            <div className="space-y-1">
              <label className="block font-medium text-foreground">
                Preset<span className="ml-0.5 text-destructive">*</span>
              </label>
              <select
                value={preset}
                onChange={(e) => {
                  const id = e.target.value as PrivacyPresetId;
                  setPreset(id);
                  const spec = presets.find((p) => p.id === id);
                  if (spec && !initialRule) {
                    if (!name.trim()) setName(spec.name);
                    setReplacement(spec.defaultReplacement);
                    setMaxMatchLength(String(spec.maxMatchLength));
                  }
                }}
                className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-muted-foreground">
                {presets.find((p) => p.id === preset)?.description}
              </p>
            </div>
          )}

          {source === "regex" && (
            <div className="space-y-1">
              <label className="block font-medium text-foreground">
                Pattern<span className="ml-0.5 text-destructive">*</span>
              </label>
              <input
                ref={patternRef}
                type="text"
                value={pattern}
                onChange={(e) => {
                  setPattern(e.target.value);
                  setMissing((prev) => {
                    const next = new Set(prev);
                    next.delete("pattern");
                    return next;
                  });
                }}
                placeholder="e.g. \\bEMP-\\d{6}\\b"
                className={`h-8 w-full rounded-md border bg-background px-2.5 font-mono text-xs ${
                  missing.has("pattern") ? errRing : "border-border"
                }`}
              />
            </div>
          )}

          {source === "keywords" && (
            <div className="space-y-1">
              <label className="block font-medium text-foreground">
                Keywords<span className="ml-0.5 text-destructive">*</span>
              </label>
              <textarea
                ref={keywordsRef}
                rows={3}
                value={keywordsText}
                onChange={(e) => {
                  setKeywordsText(e.target.value);
                  setMissing((prev) => {
                    const next = new Set(prev);
                    next.delete("keywords");
                    return next;
                  });
                }}
                placeholder="Comma or newline separated, e.g. project-apollo, secret-codename"
                className={`w-full rounded-md border bg-background p-2 font-mono text-xs ${
                  missing.has("keywords") ? errRing : "border-border"
                }`}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label className="block font-medium text-foreground">
              Scopes<span className="ml-0.5 text-destructive">*</span>
            </label>
            <div
              className={`flex flex-wrap gap-2 rounded-md border p-2 ${
                missing.has("scopes") ? errRing : "border-border"
              }`}
            >
              {(
                [
                  { id: "input", label: "Input" },
                  { id: "tool_result", label: "Tool result" },
                  { id: "output", label: "Output" },
                ] as const
              ).map((s) => (
                <label key={s.id} className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={scopes.includes(s.id)}
                    onChange={() => toggleScope(s.id)}
                    className="rounded border-border"
                  />
                  <span>{s.label}</span>
                </label>
              ))}
            </div>
            {hasToolResultScope && (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-600 dark:text-amber-400">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  Masking tool results alters data the agent inspects (such as database rows or
                  logs) and may affect task accuracy.
                </span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="block font-medium text-foreground">Action</label>
              <select
                value={isInputOnly ? action : "mask"}
                disabled={!isInputOnly}
                onChange={(e) => setAction(e.target.value as "mask" | "block")}
                className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs disabled:opacity-60"
              >
                <option value="mask">Mask</option>
                {isInputOnly && <option value="block">Block</option>}
              </select>
            </div>
            <div className="space-y-1">
              <label className="block font-medium text-foreground">Replacement</label>
              <input
                type="text"
                value={replacement}
                onChange={(e) => setReplacement(e.target.value)}
                placeholder="[REDACTED]"
                className="h-8 w-full rounded-md border border-border bg-background px-2 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="block font-medium text-foreground">Max Match Length</label>
              <input
                type="number"
                min={1}
                max={256}
                value={maxMatchLength}
                onChange={(e) => setMaxMatchLength(e.target.value)}
                className="h-8 w-full rounded-md border border-border bg-background px-2 font-mono text-xs"
              />
            </div>
          </div>

          {/* Inline Test Box */}
          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground flex items-center gap-1.5">
                <FlaskConical className="h-3.5 w-3.5 text-primary" />
                Test Rule
              </span>
              <button
                type="button"
                disabled={testing || !sampleText}
                onClick={() => void handleTest()}
                className="rounded-md border border-border px-2.5 py-1 text-[11px] font-medium hover:bg-accent disabled:opacity-50"
              >
                {testing ? "Testing..." : "Test"}
              </button>
            </div>
            <textarea
              rows={2}
              value={sampleText}
              onChange={(e) => setSampleText(e.target.value)}
              placeholder="Paste sample text to preview masking..."
              className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs"
            />
            {testResult && (
              <div className="rounded-md border border-border bg-muted/30 p-2.5 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>
                    {testResult.blocked
                      ? "Would block input"
                      : `${testResult.matches.length} ${testResult.matches.length === 1 ? "match" : "matches"}`}
                  </span>
                </div>
                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">
                  {testResult.blocked ? testResult.blockReason : testResult.maskedText}
                </pre>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              Save
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
