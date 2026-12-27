import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { ApprovalMode, TaskStrategy } from "@nango/shared";
import {
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  Mic,
  MicOff,
  Paperclip,
  Send,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { cn } from "../../lib/cn";

export type ChatAttachment =
  | {
      id: string;
      kind: "text";
      name: string;
      size: number;
      content: string;
    }
  | {
      id: string;
      kind: "image";
      name: string;
      size: number;
      mimeType: string;
      file: File;
      previewUrl: string;
    };

const MAX_ATTACHMENTS = 5;
const MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const STRATEGIES: ReadonlyArray<{ id: TaskStrategy; label: string; description: string }> = [
  { id: "react", label: "ReAct", description: "Step-by-step tool loop" },
  { id: "plan_execute", label: "Plan", description: "Draft plan then execute steps" },
  { id: "supervisor", label: "Supervisor", description: "Delegate across specialist agents" },
  { id: "router", label: "Router", description: "Route to the best matching agent" },
];

const APPROVAL_MODES: ReadonlyArray<{
  id: ApprovalMode;
  label: string;
  description: string;
  icon: typeof ShieldCheck;
}> = [
  {
    id: "auto",
    label: "Auto",
    description: "Pause for approval on high-risk or write calls",
    icon: ShieldCheck,
  },
  {
    id: "never",
    label: "Never",
    description: "Run tools autonomously without HITL prompts",
    icon: ShieldOff,
  },
];

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void)
    | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

function dirBasename(path: string): string {
  const clean = path.trim().replace(/[\\/]+$/, "");
  if (!clean) return path;
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export interface PromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (attachments: ChatAttachment[]) => void;
  onStop?: () => void;
  strategy: TaskStrategy;
  onStrategyChange: (strategy: TaskStrategy) => void;
  hideStrategy?: boolean;
  approvalMode: ApprovalMode;
  defaultApprovalMode?: ApprovalMode;
  onApprovalModeChange: (mode: ApprovalMode) => void;
  workingDir?: string | null;
  defaultWorkingDir?: string | null;
  onWorkingDirChange?: (dir: string | null) => void;
  disabled?: boolean;
  running?: boolean;
  canStop?: boolean;
  placeholder?: string;
  className?: string;
}

export function PromptInput({
  value,
  onChange,
  onSubmit,
  onStop,
  strategy,
  onStrategyChange,
  hideStrategy = false,
  approvalMode,
  defaultApprovalMode = "auto",
  onApprovalModeChange,
  workingDir = null,
  defaultWorkingDir = null,
  onWorkingDirChange,
  disabled = false,
  running = false,
  canStop = false,
  placeholder = "Message Nango…",
  className,
}: PromptInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceBaseTextRef = useRef("");

  const [openMenu, setOpenMenu] = useState<"strategy" | "approval" | "workdir" | null>(null);
  const [workDirDraft, setWorkDirDraft] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [listening, setListening] = useState(false);

  const speechSupported = getSpeechRecognitionCtor() !== null;

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
      recognitionRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  function stopVoice() {
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    setListening(false);
  }

  function toggleVoice() {
    if (listening) {
      stopVoice();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    setAttachError(null);
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language || "zh-CN";
    voiceBaseTextRef.current = value ? `${value.trimEnd()} ` : "";
    rec.onresult = (ev) => {
      let transcript = "";
      for (let i = 0; i < ev.results.length; i++) {
        transcript += ev.results[i]?.[0]?.transcript ?? "";
      }
      handleInput(voiceBaseTextRef.current + transcript);
    };
    rec.onerror = (ev) => {
      if (ev.error !== "aborted" && ev.error !== "no-speech") {
        setAttachError(`Voice error: ${ev.error}`);
      }
      setListening(false);
    };
    rec.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }

  async function addFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    setAttachError(null);

    const added: ChatAttachment[] = [];
    for (const file of incoming) {
      if (attachments.length + added.length >= MAX_ATTACHMENTS) {
        setAttachError(`Up to ${MAX_ATTACHMENTS} files can be attached per message.`);
        break;
      }
      const mimeType = (file.type || "").toLowerCase();
      if (SUPPORTED_IMAGE_MIMES.has(mimeType)) {
        if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
          setAttachError(`'${file.name}' exceeds the 10 MB image attachment limit.`);
          continue;
        }
        added.push({
          id: `${file.name}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: "image",
          name: file.name || "image.png",
          size: file.size,
          mimeType,
          file,
          previewUrl: URL.createObjectURL(file),
        });
        continue;
      }
      if (file.size > MAX_TEXT_ATTACHMENT_BYTES) {
        setAttachError(`'${file.name}' exceeds the 1 MB text attachment limit.`);
        continue;
      }
      const buf = new Uint8Array(await file.arrayBuffer());
      const sample = buf.subarray(0, Math.min(buf.length, 4096));
      if (sample.includes(0)) {
        setAttachError(
          `'${file.name}' is unsupported; only images (PNG/JPEG/WebP/GIF) and text/code files are supported.`,
        );
        continue;
      }
      added.push({
        id: `${file.name}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: "text",
        name: file.name,
        size: file.size,
        content: new TextDecoder().decode(buf),
      });
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added]);
    }
  }

  function submitNow() {
    if ((!value.trim() && attachments.length === 0) || disabled) return;
    if (listening) stopVoice();
    const toSend = attachments;
    setAttachments([]);
    setAttachError(null);
    onSubmit(toSend);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    submitNow();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submitNow();
    }
  }

  function handleInput(next: string) {
    onChange(next);
    const el = textareaRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    }
  }

  function handleCardClick(e: MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (target.closest("button") || target.closest("[data-composer-menu]")) return;
    textareaRef.current?.focus();
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    if (!dragging) setDragging(true);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) {
      void addFiles(e.dataTransfer.files);
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (e.clipboardData.files?.length) {
      e.preventDefault();
      void addFiles(e.clipboardData.files);
      return;
    }
    const imageFiles: File[] = [];
    for (const item of Array.from(e.clipboardData.items ?? [])) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void addFiles(imageFiles);
    }
  }

  const activeStrategy = STRATEGIES.find((s) => s.id === strategy) ?? STRATEGIES[0]!;
  const activeApproval = APPROVAL_MODES.find((m) => m.id === approvalMode) ?? APPROVAL_MODES[0]!;
  const ApprovalIcon = activeApproval.icon;
  const canSubmit = !disabled && (Boolean(value.trim()) || attachments.length > 0);

  return (
    <form onSubmit={handleFormSubmit} className={cn("border-t border-border p-3", className)}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={(e) => {
          if (e.target.files) void addFiles(e.target.files);
          e.target.value = "";
        }}
        className="hidden"
      />
      <div
        onClick={handleCardClick}
        onDragOver={handleDragOver}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={cn(
          "flex cursor-text flex-col rounded-2xl border border-input bg-background shadow-xs transition focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/25",
          dragging && "border-indigo-500 ring-2 ring-indigo-500/30",
        )}
      >
        {/* Attached file chips */}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
            {attachments.map((file) => (
              <span
                key={file.id}
                className="inline-flex max-w-52 items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-1 text-[11px] text-foreground"
              >
                {file.kind === "image" ? (
                  <img
                    src={file.previewUrl}
                    alt={file.name}
                    className="h-6 w-6 shrink-0 rounded object-cover"
                  />
                ) : (
                  <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{file.name}</span>
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  {formatFileSize(file.size)}
                </span>
                <button
                  type="button"
                  title="Remove attachment"
                  onClick={() => {
                    if (file.kind === "image") URL.revokeObjectURL(file.previewUrl);
                    setAttachments((prev) => prev.filter((a) => a.id !== file.id));
                  }}
                  className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
        )}

        {attachError && (
          <div className="flex items-center justify-between gap-2 px-3.5 pt-2 text-[11px] text-destructive">
            <span className="truncate">{attachError}</span>
            <button
              type="button"
              onClick={() => setAttachError(null)}
              className="shrink-0 hover:opacity-80"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Row 1: Full-width auto-growing text input */}
        <div className="px-3.5 pt-2.5 pb-1">
          <textarea
            ref={textareaRef}
            rows={2}
            value={value}
            onChange={(e) => handleInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            disabled={disabled}
            placeholder={listening ? "Listening…" : placeholder}
            className="max-h-40 min-h-[46px] w-full resize-none bg-transparent text-sm leading-relaxed outline-none placeholder:text-muted-foreground disabled:opacity-50"
          />
        </div>

        {/* Row 2: Tools & quick settings */}
        <div ref={toolbarRef} className="flex items-center justify-between gap-1.5 px-2 pt-1 pb-2">
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              disabled={disabled || attachments.length >= MAX_ATTACHMENTS}
              onClick={() => fileInputRef.current?.click()}
              title="Attach text/code file (or drag & drop)"
              aria-label="Attach file"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </button>

            {/* Orchestration strategy pill (built-in agents only) */}
            {!hideStrategy && (
              <div className="relative" data-composer-menu>
                <button
                  type="button"
                  onClick={() => setOpenMenu((m) => (m === "strategy" ? null : "strategy"))}
                  title="Orchestration mode"
                  className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  <span>{activeStrategy.label}</span>
                  <ChevronDown className="h-3 w-3 opacity-70" />
                </button>
                {openMenu === "strategy" && (
                  <div className="absolute bottom-9 left-0 z-40 w-56 rounded-lg border border-border bg-card p-1 shadow-xl">
                    {STRATEGIES.map((item) => {
                      const selected = item.id === strategy;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            onStrategyChange(item.id);
                            setOpenMenu(null);
                          }}
                          className={cn(
                            "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent",
                            selected && "bg-accent/60",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className={cn("font-medium", selected && "font-semibold")}>
                              {item.label}
                            </div>
                            <div className="text-[11px] text-muted-foreground">
                              {item.description}
                            </div>
                          </div>
                          {selected && (
                            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-400" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Approval mode pill (Auto / Never) */}
            <div className="relative" data-composer-menu>
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === "approval" ? null : "approval"))}
                title="Approval mode"
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs font-medium transition hover:bg-accent hover:text-foreground",
                  approvalMode === "never" ? "text-amber-500" : "text-muted-foreground",
                )}
              >
                <ApprovalIcon className="h-3.5 w-3.5 shrink-0" />
                <span>{activeApproval.label}</span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>
              {openMenu === "approval" && (
                <div className="absolute bottom-9 left-0 z-40 w-60 rounded-lg border border-border bg-card p-1 shadow-xl">
                  {APPROVAL_MODES.map((item) => {
                    const Icon = item.icon;
                    const selected = item.id === approvalMode;
                    const isDefault = item.id === defaultApprovalMode;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          onApprovalModeChange(item.id);
                          setOpenMenu(null);
                        }}
                        className={cn(
                          "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent",
                          selected && "bg-accent/60",
                        )}
                      >
                        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className={cn("font-medium", selected && "font-semibold")}>
                              {item.label}
                            </span>
                            {isDefault && (
                              <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">
                                Default
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {item.description}
                          </div>
                        </div>
                        {selected && (
                          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-400" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Working directory pill */}
            {onWorkingDirChange && (
              <div className="relative" data-composer-menu>
                <button
                  type="button"
                  onClick={() => {
                    setWorkDirDraft(workingDir ?? defaultWorkingDir ?? "");
                    setOpenMenu((m) => (m === "workdir" ? null : "workdir"));
                  }}
                  title="Work Directory"
                  className={cn(
                    "inline-flex h-7 max-w-[220px] items-center gap-1 rounded-full px-2 text-xs font-medium transition hover:bg-accent hover:text-foreground",
                    workingDir || defaultWorkingDir ? "text-indigo-400" : "text-muted-foreground",
                  )}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    {workingDir
                      ? dirBasename(workingDir)
                      : defaultWorkingDir
                        ? dirBasename(defaultWorkingDir)
                        : "Work Dir"}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                </button>
                {openMenu === "workdir" && (
                  <div className="absolute bottom-9 left-0 z-40 w-80 space-y-2 rounded-lg border border-border bg-card p-2.5 shadow-xl">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-foreground">
                        Working Directory
                      </span>
                      {workingDir && (
                        <button
                          type="button"
                          onClick={() => {
                            onWorkingDirChange(null);
                            setOpenMenu(null);
                          }}
                          className="text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        value={workDirDraft}
                        onChange={(e) => setWorkDirDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            onWorkingDirChange(workDirDraft.trim() || null);
                            setOpenMenu(null);
                          }
                        }}
                        placeholder="e.g. D:\AI\my-project"
                        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-[11px] outline-none focus:border-indigo-400"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          onWorkingDirChange(workDirDraft.trim() || null);
                          setOpenMenu(null);
                        }}
                        className="h-7 shrink-0 rounded-md bg-indigo-600 px-2 text-[11px] font-medium text-white hover:bg-indigo-500"
                      >
                        Apply
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={disabled || !speechSupported}
              onClick={toggleVoice}
              title={
                !speechSupported
                  ? "Voice input not supported in this browser"
                  : listening
                    ? "Stop voice input"
                    : "Voice input"
              }
              aria-label={listening ? "Stop voice input" : "Voice input"}
              className={cn(
                "inline-flex h-7 w-7 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40",
                listening
                  ? "animate-pulse bg-destructive/15 text-destructive hover:bg-destructive/25"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {listening ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
            </button>

            {running && canStop && onStop && (
              <button
                type="button"
                onClick={onStop}
                title="Stop active run"
                aria-label="Stop active run"
                className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-destructive/90 text-white transition hover:bg-destructive"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            )}

            <button
              type="submit"
              disabled={!canSubmit}
              title={running ? "Steer active run" : "Send message"}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-white transition disabled:opacity-40",
                running ? "bg-amber-600 hover:bg-amber-500" : "bg-indigo-600 hover:bg-indigo-500",
              )}
            >
              <Send className="h-3 w-3" />
              <span>{running ? "Steer" : "Send"}</span>
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}
