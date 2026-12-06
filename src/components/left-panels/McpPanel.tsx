"use client";

/**
 * McpPanel — MCP server management in the left sidebar.
 */

import {
  RefreshCw,
  Plus,
  Trash2,
  SquarePen,
  X,
  Globe,
  Lock,
  ToggleLeft,
  ToggleRight,
  CircleAlert,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Search,
  Download,
  Check,
} from "lucide-react";
import {
  MCP_MARKET_CATALOG,
  filterMarketCatalog,
  type McpMarketItem,
} from "@/lib/mcp/market-catalog";
import { alphabeticCompare } from "@/lib/utils/sort";
import {
  type ReactNode,
  useState,
  useEffect,
  useCallback,
  useMemo,
  type FormEvent,
} from "react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useRouter, usePathname } from "next/navigation";
import { getProviderLabel } from "@/lib/constants/providers";
import type { McpToolSnapshot } from "@/lib/db/schema";
import { useResourcePermissions } from "@/hooks/useResourcePermissions";
import { useStoredValue } from "@/hooks/useStoredValue";
import { toast } from "sonner";
import { McpServerInfoDialog } from "./mcp/McpServerInfoDialog";

// Types

interface McpServerRow {
  id: string;
  name: string;
  group: string | null;
  description: string | null;
  note?: string | null;
  type: string;
  url: string;
  headers: Record<string, string> | null;
  command?: string | null;
  args?: string[] | null;
  env?: Record<string, string> | null;
  cwd?: string | null;
  credentialId: string | null;
  credentialHeader: string | null;
  credentialEnvName?: string | null;
  enabled: boolean;
  visibility: string;
  tools: McpToolSnapshot[] | null;
  // Server-reported metadata from the most recent `initialize`
  // handshake. All optional / nullable: a server before its first
  // discover, or one running an older MCP spec, may have all of
  // these as null. @see /api/mcp-servers/[id]/discover.
  serverName: string | null;
  serverVersion: string | null;
  serverTitle: string | null;
  serverDescription: string | null;
  serverInstructions: string | null;
  // MCP v2 protocol negotiation results
  protocolEra: string | null;
  protocolVersion: string | null;
  serverCapabilities: Record<string, unknown> | null;
  prompts: Array<{ name: string; description?: string }> | null;
  resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }> | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface RuntimeEnvItem {
  id: string;
  label: string;
  available: boolean;
  detail: string;
  installHint?: string;
  installCommand?: string;
}

interface RuntimeEnvResponse {
  isDesktop: boolean;
  runtimes: RuntimeEnvItem[];
}

interface CredentialOption {
  id: string;
  name: string;
  provider: string | null;
}

// Server form dialog

interface HeaderEntry {
  key: string;
  value: string;
}

interface ServerFormState {
  name: string;
  group: string;
  newGroupName: string;
  type: "sse" | "http" | "stdio";
  url: string;
  command: string;
  args: string;
  cwd: string;
  credentialId: string;
  credentialEnvName: string;
  note: string;
  headers: HeaderEntry[];
  envEntries: HeaderEntry[];
  error: string;
}

export function parseStdioArgs(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Support shell-like quoted tokens or whitespace-separated tokens
  const tokens: string[] = [];
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    if (match[1] !== undefined) {
      tokens.push(match[1].replace(/\\"/g, '"'));
    } else if (match[2] !== undefined) {
      tokens.push(match[2].replace(/\\'/g, "'"));
    } else if (match[3] !== undefined) {
      tokens.push(match[3]);
    }
  }
  return tokens.length > 0 ? tokens : null;
}

export function formatStdioArgs(args: string[] | null | undefined): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(" ");
}

function headersToEntries(headers: Record<string, string> | null): HeaderEntry[] {
  if (!headers) return [];
  return Object.entries(headers).map(([key, value]) => ({ key, value }));
}

function entriesToHeaders(entries: HeaderEntry[]): Record<string, string> | null {
  const filtered = entries.filter((e) => e.key.trim());
  if (filtered.length === 0) return null;
  const result: Record<string, string> = {};
  for (const e of filtered) result[e.key.trim()] = e.value;
  return result;
}

function initialFormState(editing?: McpServerRow, prefill?: McpMarketItem): ServerFormState {
  const currentGroup = editing?.group?.trim();
  if (!editing && prefill) {
    return {
      name: prefill.name,
      group: "__NONE__",
      newGroupName: "",
      type: prefill.type,
      url: prefill.url ?? "",
      command: prefill.command ?? "",
      args: formatStdioArgs(prefill.args),
      cwd: "",
      credentialId: "",
      credentialEnvName: prefill.credentialEnvName ?? "",
      note: prefill.setupHint ?? "",
      headers: [],
      envEntries: headersToEntries(prefill.env ?? null),
      error: "",
    };
  }
  return {
    name: editing?.name ?? "",
    group: currentGroup ? currentGroup : "__NONE__",
    newGroupName: "",
    type: (editing?.type as "sse" | "http" | "stdio") ?? "http",
    url: editing?.url ?? "",
    command: editing?.command ?? "",
    args: formatStdioArgs(editing?.args),
    cwd: editing?.cwd ?? "",
    credentialId: editing?.credentialId ?? "",
    credentialEnvName: editing?.credentialEnvName ?? "",
    note: editing?.note ?? "",
    headers: headersToEntries(editing?.headers ?? null),
    envEntries: headersToEntries(editing?.env ?? null),
    error: "",
  };
}

interface ServerFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (server: McpServerRow) => void;
  editing?: McpServerRow;
  prefill?: McpMarketItem;
  credentials: CredentialOption[];
  existingGroups: string[];
}

function ServerFormDialog({
  open,
  onOpenChange,
  onSuccess,
  editing,
  prefill,
  credentials,
  existingGroups,
}: ServerFormDialogProps): ReactNode {
  const isEdit = Boolean(editing);
  const [form, setForm] = useState<ServerFormState>(initialFormState(editing, prefill));
  const [submitting, setSubmitting] = useState(false);
  const [browserWarning, setBrowserWarning] = useState<string | null>(null);

  // Reset form when dialog opens/closes or editing/prefill target changes.
  // Use a ref to detect prop changes without triggering the lint rule.
  const formKey = `${editing?.id ?? prefill?.id ?? "new"}::${open}`;
  const [lastKey, setLastKey] = useState(formKey);
  if (formKey !== lastKey) {
    setLastKey(formKey);
    setForm(initialFormState(editing, prefill));
    setBrowserWarning(null);
  }

  // One-shot local Chrome/Edge detection when installing browser-based MCPs
  // from the market so `--browser` defaults to an installed browser.
  useEffect(() => {
    if (
      !open
      || isEdit
      || (prefill?.id !== "playwright" && prefill?.id !== "chrome-devtools")
    ) {
      return;
    }

    let cancelled = false;
    void fetch("/api/mcp-servers/browser-env")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { detected?: string[]; recommendedBrowser?: string | null } | null) => {
        if (cancelled || !data) return;
        if (prefill?.id === "playwright" && data.recommendedBrowser === "msedge") {
          setForm((prev) => {
            if (!prev.args.includes("--browser chrome")) return prev;
            return {
              ...prev,
              args: prev.args.replace("--browser chrome", "--browser msedge"),
            };
          });
        } else if (data.recommendedBrowser === null) {
          setBrowserWarning(
            "Neither Chrome nor Edge was detected in standard paths on this host. Install one or update --browser in Arguments.",
          );
        }
      })
      .catch(() => {
        // Ignore probe errors; user can still edit Arguments directly
      });

    return () => {
      cancelled = true;
    };
  }, [open, isEdit, prefill?.id]);

  function setField<K extends keyof ServerFormState>(key: K, value: ServerFormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function updateHeader(index: number, field: "key" | "value", val: string) {
    setForm((f) => {
      const next = [...f.headers];
      next[index] = { ...next[index], [field]: val };
      return { ...f, headers: next };
    });
  }

  function removeHeader(index: number) {
    setForm((f) => ({ ...f, headers: f.headers.filter((_, i) => i !== index) }));
  }

  function addHeader() {
    setForm((f) => ({ ...f, headers: [...f.headers, { key: "", value: "" }] }));
  }

  function updateEnvEntry(index: number, field: "key" | "value", val: string) {
    setForm((f) => {
      const next = [...f.envEntries];
      next[index] = { ...next[index], [field]: val };
      return { ...f, envEntries: next };
    });
  }

  function removeEnvEntry(index: number) {
    setForm((f) => ({ ...f, envEntries: f.envEntries.filter((_, i) => i !== index) }));
  }

  function addEnvEntry() {
    setForm((f) => ({ ...f, envEntries: [...f.envEntries, { key: "", value: "" }] }));
  }

  const existingGroupMatch = useMemo(() => {
    if (form.group !== "__NEW_GROUP__") return null;
    return findExistingGroupMatch(form.newGroupName, existingGroups);
  }, [form.group, form.newGroupName, existingGroups]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setField("error", "");

    if (form.type === "stdio") {
      if (!form.name.trim() || !form.command.trim()) {
        setField("error", "Name and Command are required.");
        return;
      }
    } else if (!form.name.trim() || !form.url.trim()) {
      setField("error", "Name and URL are required.");
      return;
    }

    if (form.group === "__NEW_GROUP__") {
      const trimmed = form.newGroupName.trim();
      if (!trimmed) {
        setField("error", "Group name is required when creating a new group.");
        return;
      }
      if (trimmed.length > 100) {
        setField("error", "Group name must not exceed 100 characters.");
        return;
      }
    }

    let finalGroup: string | null = null;
    if (form.group === "__NEW_GROUP__") {
      finalGroup = existingGroupMatch ?? form.newGroupName.trim();
    } else if (form.group && form.group !== "__NONE__") {
      finalGroup = form.group.trim();
    }

    setSubmitting(true);
    try {
      const trimmedNote = form.note.trim() || null;
      const body: Record<string, unknown> =
        form.type === "stdio"
          ? {
              name: form.name.trim(),
              type: "stdio",
              url: "",
              command: form.command.trim(),
              args: parseStdioArgs(form.args),
              cwd: form.cwd.trim() || null,
              env: entriesToHeaders(form.envEntries),
              credentialId: form.credentialId || null,
              credentialEnvName: form.credentialEnvName.trim() || null,
              note: trimmedNote,
              group: finalGroup,
            }
          : {
              name: form.name.trim(),
              type: form.type,
              url: form.url.trim(),
              credentialId: form.credentialId || null,
              headers: entriesToHeaders(form.headers),
              note: trimmedNote,
              group: finalGroup,
            };

      const url = isEdit
        ? `/api/mcp-servers/${editing!.id}`
        : "/api/mcp-servers";
      const method = isEdit ? "PATCH" : "POST";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        // Standard error envelope from API HOFs is
        // `{ ok:false, code, message, requestId }`; `error` is kept
        // as a fallback for any un-migrated path.
        const data = (await res.json()) as { message?: string; error?: string };
        setField("error", data.message ?? data.error ?? "Request failed");
        return;
      }

      const server = (await res.json()) as McpServerRow;
      onOpenChange(false);
      onSuccess(server);
    } catch {
      setField("error", "Unexpected error — please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {isEdit ? "Edit MCP Server" : prefill ? `Install ${prefill.name}` : "New MCP Server"}
          </DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3 py-2">
          {browserWarning && (
            <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300">
              {browserWarning}
            </p>
          )}
          {/* Name */}
          <div className="grid grid-cols-[80px_1fr] items-center gap-2">
            <Label htmlFor="mcp-name">Name <span className="text-destructive">*</span></Label>
            <Input
              id="mcp-name"
              data-testid="mcp-name-input"
              value={form.name}
              onChange={(e) => setField("name", e.target.value)}
              required
              placeholder="e.g. My Search Server"
            />
          </div>

          {/* Group */}
          <div className="grid grid-cols-[80px_1fr] items-center gap-2">
            <Label id="mcp-group-label" htmlFor="mcp-group-select">Group</Label>
            <Select
              value={form.group}
              items={[
                { value: "__NONE__", label: "(No group)" },
                ...existingGroups.map((g) => ({ value: g, label: g })),
                { value: "__NEW_GROUP__", label: "+ Create new group..." },
              ]}
              onValueChange={(v) => { if (v != null) setField("group", v); }}
            >
              <SelectTrigger
                id="mcp-group-select"
                className="w-full"
                aria-labelledby="mcp-group-label"
                data-testid="mcp-group-select"
              >
                <SelectValue placeholder="Select group">
                  {form.group === "__NEW_GROUP__" ? (
                    <span className="text-primary font-semibold">
                      + Create new group...
                    </span>
                  ) : form.group === "__NONE__" ? (
                    "(No group)"
                  ) : (
                    form.group || "(No group)"
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__NONE__" label="(No group)">
                  (No group)
                </SelectItem>
                {existingGroups.map((g) => (
                  <SelectItem key={g} value={g} label={g}>
                    {g}
                  </SelectItem>
                ))}
                <SelectItem
                  value="__NEW_GROUP__"
                  label="+ Create new group..."
                  className="text-primary font-semibold"
                >
                  + Create new group...
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* New Group Name Input if __NEW_GROUP__ */}
          {form.group === "__NEW_GROUP__" && (
            <div className="space-y-1">
              <div className="grid grid-cols-[80px_1fr] items-center gap-2">
                <Label htmlFor="mcp-new-group">
                  Group Name <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="mcp-new-group"
                  data-testid="mcp-new-group-input"
                  value={form.newGroupName}
                  onChange={(e) => setField("newGroupName", e.target.value)}
                  required
                  maxLength={100}
                  placeholder="e.g. Database, Testing, Search"
                  autoFocus
                />
              </div>
              {existingGroupMatch && (
                <p className="text-[11px] text-muted-foreground pl-[88px]">
                  Note: Group &quot;{existingGroupMatch}&quot; already exists. Server will be added to it.
                </p>
              )}
            </div>
          )}

          {/* Transport Type */}
          <div className="grid grid-cols-[80px_1fr] items-center gap-2">
            <Label id="mcp-transport-label">Transport <span className="text-destructive">*</span></Label>
            <Select
              value={form.type}
              items={[
                { value: "http", label: "HTTP" },
                { value: "sse", label: "SSE" },
                { value: "stdio", label: "STDIO" },
              ]}
              onValueChange={(v) => { if (v) setField("type", v as "http" | "sse" | "stdio"); }}
            >
              <SelectTrigger
                className="w-full"
                aria-labelledby="mcp-transport-label"
                data-testid="mcp-transport-select"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="sse">SSE</SelectItem>
                <SelectItem value="stdio">STDIO</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {form.type === "stdio" ? (
            <>
              {/* Command */}
              <div className="grid grid-cols-[80px_1fr] items-center gap-2">
                <Label htmlFor="mcp-command">Command <span className="text-destructive">*</span></Label>
                <Input
                  id="mcp-command"
                  data-testid="mcp-command-input"
                  value={form.command}
                  onChange={(e) => setField("command", e.target.value)}
                  required
                  placeholder="e.g. npx, uvx, node"
                />
              </div>

              {/* Args */}
              <div className="grid grid-cols-[80px_1fr] items-center gap-2">
                <Label htmlFor="mcp-args">Arguments</Label>
                <Input
                  id="mcp-args"
                  data-testid="mcp-args-input"
                  value={form.args}
                  onChange={(e) => setField("args", e.target.value)}
                  placeholder="e.g. -y @playwright/mcp@latest"
                />
              </div>

              {/* Working Directory */}
              <div className="grid grid-cols-[80px_1fr] items-center gap-2">
                <Label htmlFor="mcp-cwd">CWD</Label>
                <Input
                  id="mcp-cwd"
                  data-testid="mcp-cwd-input"
                  value={form.cwd}
                  onChange={(e) => setField("cwd", e.target.value)}
                  placeholder="Optional working directory"
                />
              </div>
            </>
          ) : (
            /* URL */
            <div className="grid grid-cols-[80px_1fr] items-center gap-2">
              <Label htmlFor="mcp-url">URL <span className="text-destructive">*</span></Label>
              <Input
                id="mcp-url"
                data-testid="mcp-url-input"
                type="url"
                value={form.url}
                onChange={(e) => setField("url", e.target.value)}
                required
                placeholder="http://localhost:1234/mcp"
              />
            </div>
          )}

          {/* Credential */}
          <div className="grid grid-cols-[80px_1fr] items-center gap-2">
            <Label id="mcp-credential-label">Credential</Label>
            <Select
              value={form.credentialId}
              items={[
                { value: "", label: "None" },
                ...credentials.map((c) => ({
                  value: c.id,
                  label: c.name + (c.provider ? ` (${getProviderLabel(c.provider)})` : ""),
                })),
              ]}
              onValueChange={(v) => setField("credentialId", v ?? "")}
            >
              <SelectTrigger
                className="w-full"
                aria-labelledby="mcp-credential-label"
                data-testid="mcp-credential-select"
                data-placeholder={!form.credentialId}
              >
                <SelectValue placeholder="None (no auth)" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">None</SelectItem>
                {credentials.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}{c.provider ? ` (${getProviderLabel(c.provider)})` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {form.type === "stdio" && form.credentialId && (
            <div className="grid grid-cols-[80px_1fr] items-center gap-2">
              <Label htmlFor="mcp-credential-env-name">Env Name</Label>
              <Input
                id="mcp-credential-env-name"
                data-testid="mcp-credential-env-name-input"
                value={form.credentialEnvName}
                onChange={(e) => setField("credentialEnvName", e.target.value)}
                placeholder="MCP_API_KEY (default)"
              />
            </div>
          )}

          {form.type === "stdio" ? (
            /* Environment Variables */
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  Environment Variables
                </p>
                <button
                  type="button"
                  onClick={addEnvEntry}
                  className="cursor-pointer inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <Plus className="h-3 w-3" />
                  Add
                </button>
              </div>
              <p className="text-xs text-red-600 dark:text-red-400">
                Do NOT put API keys or tokens here. Bind a Credential above instead.
              </p>
              {form.envEntries.length > 0 && (
                <div className="space-y-1.5">
                  {form.envEntries.map((entry, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      <Input
                        value={entry.key}
                        onChange={(e) => updateEnvEntry(i, "key", e.target.value)}
                        placeholder="ENV_NAME"
                        className="h-7 text-xs flex-1"
                      />
                      <Input
                        value={entry.value}
                        onChange={(e) => updateEnvEntry(i, "value", e.target.value)}
                        placeholder="Value"
                        className="h-7 text-xs flex-1"
                      />
                      <button
                        type="button"
                        onClick={() => removeEnvEntry(i)}
                        className="cursor-pointer shrink-0 rounded p-0.5 text-muted-foreground/40 hover:text-destructive"
                        aria-label="Remove environment variable"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            /* Headers */
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  Headers
                </p>
                <button
                  type="button"
                  onClick={addHeader}
                  className="cursor-pointer inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <Plus className="h-3 w-3" />
                  Add
                </button>
              </div>
              <p className="text-xs text-red-600 dark:text-red-400">
                Do NOT put API keys or tokens here. Use a Credential instead.
              </p>
              {form.headers.length > 0 && (
                <div className="space-y-1.5">
                  {form.headers.map((h, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      <Input
                        value={h.key}
                        onChange={(e) => updateHeader(i, "key", e.target.value)}
                        placeholder="Header name"
                        className="h-7 text-xs flex-1"
                      />
                      <Input
                        value={h.value}
                        onChange={(e) => updateHeader(i, "value", e.target.value)}
                        placeholder="Value"
                        className="h-7 text-xs flex-1"
                      />
                      <button
                        type="button"
                        onClick={() => removeHeader(i)}
                        className="cursor-pointer shrink-0 rounded p-0.5 text-muted-foreground/40 hover:text-destructive"
                        aria-label="Remove header"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Setup Tips / Note */}
          <div className="space-y-1">
            <Label htmlFor="mcp-note" className="text-xs text-muted-foreground">
              Setup Tips / Note
            </Label>
            <Textarea
              id="mcp-note"
              data-testid="mcp-note-input"
              value={form.note}
              onChange={(e) => setField("note", e.target.value)}
              rows={5}
              maxLength={4000}
              className="field-sizing-fixed resize-none overflow-y-auto text-xs leading-relaxed"
              placeholder="Optional configuration tips or mode flags for future reference"
            />
          </div>

          {form.error && <p className="text-sm text-destructive">{form.error}</p>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              data-testid="mcp-cancel-button"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={submitting}
              data-testid="mcp-submit-button"
            >
              {submitting ? (isEdit ? "Saving…" : "Creating…") : (isEdit ? "Save" : "Create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// Section header

interface ServerHeaderProps {
  /** Active when the URL points at this server (`/mcp/test/<id>/...`).
   *  Used to highlight the row in the panel so users can see which
   *  server's tools the main panel is showing. */
  active: boolean;
  server: McpServerRow;
  isOwner: boolean;
  refreshing: boolean;
  /** Name-level click: select this server and navigate the main panel
   *  to its first tool. Scoped to the name text (not the whole row)
   *  to match Agent / Skill / DataSource / SSH panels and avoid
   *  hijacking clicks on the inline visibility / enabled toggles. */
  onSelect: () => void;
  onEdit: () => void;
  onRefresh: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onToggleVisibility: (visibility: string) => void;
  onDelete: () => void;
}

// Group header & localStorage helper

export const LS_KEY_COLLAPSED_GROUPS = "mcp-panel-collapsed-groups";
export const SSR_EMPTY_SET: Set<string> = Object.freeze(new Set<string>()) as Set<string>;

export function parseCollapsedGroups(raw: string | null): Set<string> {
  if (!raw) return SSR_EMPTY_SET;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed as string[]);
    }
    if (typeof parsed === "object" && parsed !== null) {
      return new Set(Object.keys(parsed).filter((k) => Boolean(parsed[k])));
    }
    return SSR_EMPTY_SET;
  } catch {
    return SSR_EMPTY_SET;
  }
}

export function serializeCollapsedGroups(set: Set<string>): string {
  return JSON.stringify(Array.from(set));
}

export function groupMcpServers<T extends { name: string; group?: string | null }>(servers: T[]) {
  const set = new Set<string>();
  for (const s of servers) {
    const g = s.group?.trim();
    if (g) set.add(g);
  }
  const existingGroups = Array.from(set).sort(alphabeticCompare);

  if (existingGroups.length === 0) {
    return { existingGroups: [], grouped: null };
  }

  const groupMap = new Map<string, T[]>();
  for (const g of existingGroups) {
    groupMap.set(g, []);
  }
  const ungrouped: T[] = [];

  for (const server of servers) {
    const g = server.group?.trim();
    if (g && groupMap.has(g)) {
      groupMap.get(g)!.push(server);
    } else {
      ungrouped.push(server);
    }
  }

  const sortFn = (a: T, b: T) => alphabeticCompare(a.name, b.name);

  const groups: { name: string; servers: T[] }[] = [];
  for (const g of existingGroups) {
    const list = groupMap.get(g)!;
    list.sort(sortFn);
    groups.push({ name: g, servers: list });
  }

  if (ungrouped.length > 0) {
    ungrouped.sort(sortFn);
    groups.push({ name: "Ungrouped", servers: ungrouped });
  }

  return { existingGroups, grouped: groups };
}

export function findExistingGroupMatch(newGroupName: string, existingGroups: string[]): string | null {
  const trimmed = newGroupName.trim().toLowerCase();
  if (!trimmed) return null;
  return existingGroups.find((g) => g.toLowerCase() === trimmed) ?? null;
}

interface McpGroupHeaderProps {
  name: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}

function McpGroupHeader({ name, count, collapsed, onToggle }: McpGroupHeaderProps) {
  const isUngrouped = name === "Ungrouped";

  return (
    <button
      type="button"
      onClick={onToggle}
      data-testid="mcp-group-header"
      data-group-name={name}
      className="flex w-full items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-foreground/90 bg-muted/20 hover:bg-muted/50 transition-colors cursor-pointer select-none border-b border-border/40"
      aria-expanded={!collapsed}
    >
      {collapsed ? (
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
      ) : (
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
      )}
      {collapsed ? (
        <Folder
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-colors",
            isUngrouped
              ? "text-muted-foreground/70"
              : "text-amber-500/80 dark:text-amber-400/80",
          )}
        />
      ) : (
        <FolderOpen
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-colors",
            isUngrouped
              ? "text-muted-foreground/70"
              : "text-amber-500/80 dark:text-amber-400/80",
          )}
        />
      )}
      <span
        className={cn(
          "truncate flex-1 text-left text-xs tracking-tight",
          isUngrouped
            ? "font-normal text-muted-foreground italic"
            : "font-semibold text-foreground",
        )}
      >
        {name}
      </span>
      <span className="rounded-full bg-muted/80 px-1.5 py-0.5 text-[10px] font-normal leading-none text-muted-foreground">
        {count}
      </span>
    </button>
  );
}

function ServerHeader({
  active,
  server,
  refreshing,
  onSelect,
  onEdit,
  onRefresh,
  onToggleEnabled,
  onToggleVisibility,
  onDelete,
}: ServerHeaderProps) {
  const { canEdit, canDelete, canChangeVisibility } = useResourcePermissions({
    visibility: server.visibility as "private" | "public",
    createdBy: server.createdBy,
  });

  const [showCapabilities, setShowCapabilities] = useState(false);
  const toolCount = server.tools?.length ?? 0;
  const isPublic = server.visibility === "public";

  // Server-reported metadata captured during the last `initialize`
  // handshake. `serverDescription` (one-line) is preferred over
  // `serverInstructions` (longer-form) for the secondary header
  // line; fall back when only one is present. Both null on servers
  // running an older MCP spec / before the first discover scan.
  const subtitle =
    refreshing && server.type === "stdio"
      ? "Starting local process (first run may take 10–60s)…"
      : (server.serverDescription ?? server.serverInstructions ?? null);
  const version = server.serverVersion ?? null;

  // Server version badge: shows version text, colored by protocol era
  // Green = MCP V2, gray = V1 or unknown. Clickable to open capabilities dialog.
  const isV2 = server.protocolEra === "modern";
  const versionBadge = version
    ? { label: `v${version}`, color: isV2 ? "bg-emerald-500/20 text-emerald-600 dark:text-emerald-400" : "bg-muted text-muted-foreground" }
    : server.protocolEra
      ? { label: isV2 ? "V2" : "V1", color: isV2 ? "bg-emerald-500/20 text-emerald-600 dark:text-emerald-400" : "bg-muted text-muted-foreground" }
      : null;

  return (
    // Two rows so the description on line 2 can use the full panel
    // width — line 1 is constrained by the action icons on its right,
    // but line 2 sits below them and runs edge-to-edge. Disabled
    // servers fade to opacity-50 (matches agent rows); the action
    // icons stay clickable through the dim because opacity-50 is
    // purely visual, not pointer-blocking.
    //
    // Background: transparent in the resting state — the row used to
    // carry `bg-muted/40` to separate it from the nested tool list
    // that lived inside it, but the tool list moved to the main panel
    // so the contrast is no longer needed. `bg-accent` on active and
    // a faint hover keep the row recognisably interactive.
    <div
      data-testid="panel-row"
      data-name={server.name}
      data-server-id={server.id}
      data-enabled={String(server.enabled)}
      data-visibility={server.visibility}
      className={cn(
        "flex flex-col gap-0.5 border-t border-border/60 first:border-t-0 px-2 py-1.5 transition-colors",
        active ? "bg-accent" : "hover:bg-muted/40",
        !server.enabled && "opacity-50",
      )}
    >
      <div className="flex items-center gap-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            onClick={onSelect}
            className="cursor-pointer truncate text-left text-xs font-medium hover:underline underline-offset-2 shrink-0 max-w-[calc(100%-2.25rem)]"
            aria-label={`Select ${server.name}`}
            data-action="open-mcp-server"
            title={version ? `${server.name} (v${version})` : server.name}
          >
            {server.name}
          </button>
          {versionBadge && (
            <button
              type="button"
              onClick={() => setShowCapabilities(true)}
              data-testid="version-badge"
              className={cn(
                "ml-1 rounded-full px-1.5 py-0.5 text-[10px] leading-none shrink-0 cursor-pointer hover:opacity-80 transition-opacity",
                versionBadge.color,
              )}
              title="Click to view server capabilities"
            >
              {versionBadge.label}
            </button>
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {/* Refresh tools */}
        {canEdit && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="cursor-pointer rounded p-0.5 text-muted-foreground/40 hover:text-foreground disabled:opacity-50"
            aria-label={`Refresh tools for ${server.name}`}
            data-action="refresh-tools"
            data-testid="refresh-tools-button"
          >
            <RefreshCw className={cn("h-3 w-3", refreshing && "animate-spin")} />
          </button>
        )}

        {/* Edit */}
        {canEdit && (
          <button
            type="button"
            onClick={onEdit}
            className="cursor-pointer rounded p-0.5 text-muted-foreground/40 hover:text-foreground"
            aria-label={`Edit server ${server.name}`}
            data-action="edit-server"
            data-testid="edit-server-button"
          >
            <SquarePen className="h-3 w-3" />
          </button>
        )}

        {/* Delete */}
        {canDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="cursor-pointer rounded p-0.5 text-muted-foreground/40 hover:text-destructive"
            aria-label={`Delete server ${server.name}`}
            data-action="delete-server"
            data-testid="delete-server-button"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}

        {/* Visibility */}
        {canChangeVisibility ? (
          <button
            type="button"
            onClick={() => onToggleVisibility(isPublic ? "private" : "public")}
            className="cursor-pointer rounded p-0.5 text-muted-foreground/40 hover:text-foreground"
            aria-label={isPublic ? `Set ${server.name} to private` : `Set ${server.name} to public`}
            data-action="toggle-visibility"
            data-testid="toggle-visibility-button"
          >
            {isPublic
              ? <Globe className="h-3 w-3 text-foreground/60" />
              : <Lock className="h-3 w-3" />
            }
          </button>
        ) : (
          isPublic
            ? <Globe className="h-3 w-3 text-muted-foreground/40" />
            : <Lock className="h-3 w-3 text-muted-foreground/40" />
        )}

        {/* Active — green check: ok, red alert: error, slash: disabled */}
        {canChangeVisibility ? (
          <button
            type="button"
            onClick={() => onToggleEnabled(!server.enabled)}
            className="cursor-pointer rounded p-0.5 hover:text-foreground"
            aria-label={server.enabled ? `Disable server ${server.name}` : `Enable server ${server.name}`}
            data-action="toggle-enabled"
            data-testid="toggle-enabled-button"
          >
            {!server.enabled
              ? <ToggleLeft className="h-3.5 w-3.5 text-muted-foreground/40" />
              : toolCount > 0
                ? <ToggleRight className="h-3.5 w-3.5 text-emerald-500" />
                : <CircleAlert className="h-3.5 w-3.5 text-red-400/60" />
            }
          </button>
        ) : (
          !server.enabled
            ? <ToggleLeft className="h-3.5 w-3.5 text-muted-foreground/40" />
            : toolCount > 0
              ? <ToggleRight className="h-3.5 w-3.5 text-emerald-500" />
              : <CircleAlert className="h-3.5 w-3.5 text-red-400/60" />
        )}
        </div>
      </div>

      {/* Line 2 — server-reported description / instructions. Lives
          OUTSIDE the row-1 flex so it can run edge-to-edge instead of
          being clipped by the action icons on the right. Truncates
          with ellipsis; the panel is resizable, so users can widen
          it to read long descriptions instead of relying on a tooltip.
          ALWAYS rendered (falls back to a non-breaking space when the
          server has no description) so every row in the list has the
          same fixed height — visual scanning across rows is easier
          when items don't shift vertically.
          Passive (not clickable) to match the other left panels:
          navigation lives on the name only, so toggles in the right
          cluster don't compete with row-wide click bubbling. */}
      <p
        className="truncate text-xs font-normal text-muted-foreground/70"
        title={subtitle ?? undefined}
      >
        {subtitle ?? "\u00A0"}
      </p>

      {/* Server info dialog */}
      {showCapabilities && (
        <McpServerInfoDialog
          server={server}
          onClose={() => setShowCapabilities(false)}
        />
      )}
    </div>
  );
}

// Main component
//
// (`ToolRow` previously rendered inside an expandable section of each
// server row. The tool list moved into the main panel as a dedicated
// column with search, so it's no longer needed here — see
// `src/app/(workspace)/mcp/test/[serverId]/[toolName]/page.tsx`.)

function McpTabButton({
  label,
  count,
  active,
  testId,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  testId: string;
  onClick: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-sm font-medium border-b-2 transition-colors",
        active
          ? "border-primary text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
      <span
        className={cn(
          "rounded-full px-1.5 py-0.5 text-[10px] leading-none",
          active ? "bg-primary/20 text-foreground" : "bg-muted text-muted-foreground",
        )}
      >
        {count}
      </span>
    </button>
  );
}

export function McpPanel(): ReactNode {
  const router = useRouter();
  const pathname = usePathname();
  const [servers, setServers] = useState<McpServerRow[]>([]);
  const [loading, setLoading] = useState(true);

  // Derive active server from URL: /mcp/test/<serverId>
  // (server row uses this for the active highlight; tool selection
  // lives in the main panel as component state, not in the URL.)
  const mcpTestMatch = pathname.match(/^\/mcp\/test\/([^/]+)/);
  const activeServerId = mcpTestMatch?.[1] ?? null;
  const [deleteTarget, setDeleteTarget] = useState<McpServerRow | null>(null);
  const [currentUserId, setCurrentUserId] = useState("");
  const [credentials, setCredentials] = useState<CredentialOption[]>([]);

  // Tab & Market state
  const [activeTab, setActiveTab] = useState<"installed" | "market">("installed");
  const [marketQuery, setMarketQuery] = useState("");
  const [runtimeEnv, setRuntimeEnv] = useState<RuntimeEnvResponse | null>(null);
  const [runtimeEnvLoading, setRuntimeEnvLoading] = useState(false);

  const refreshRuntimeEnv = useCallback(async () => {
    setRuntimeEnvLoading(true);
    try {
      const res = await fetch("/api/mcp-servers/runtime-env?refresh=1");
      if (res.ok) {
        const data = (await res.json()) as RuntimeEnvResponse;
        setRuntimeEnv(data);
      }
    } catch {
      // Ignore probe failure; Market remains usable without indicator bar.
    } finally {
      setRuntimeEnvLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab !== "market" || runtimeEnv !== null) return;
    let cancelled = false;
    void fetch("/api/mcp-servers/runtime-env")
      .then((res) => (res.ok ? (res.json() as Promise<RuntimeEnvResponse>) : null))
      .then((data) => {
        if (!cancelled && data) {
          setRuntimeEnv(data);
        }
      })
      .catch(() => {
        // Ignore probe failure; Market remains usable without indicator bar.
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, runtimeEnv]);

  // Dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerRow | undefined>(undefined);
  const [marketPrefill, setMarketPrefill] = useState<McpMarketItem | undefined>(undefined);
  // Per-server refreshing state
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(new Set());

  // Collapsed groups (persisted via useStoredValue for SSR safety)
  const { value: collapsedGroups, write: writeCollapsedGroups } =
    useStoredValue<Set<string>>({
      key: LS_KEY_COLLAPSED_GROUPS,
      parse: parseCollapsedGroups,
      serialize: serializeCollapsedGroups,
      serverDefault: SSR_EMPTY_SET,
    });

  const toggleGroup = useCallback(
    (groupName: string) => {
      const next = new Set(collapsedGroups);
      if (next.has(groupName)) {
        next.delete(groupName);
      } else {
        next.add(groupName);
      }
      writeCollapsedGroups(next);
    },
    [collapsedGroups, writeCollapsedGroups],
  );

  // Fetch current user ID
  useEffect(() => {
    async function fetchUserId() {
      try {
        const res = await fetch("/api/auth/get-session");
        if (res.ok) {
          const data = await res.json();
          setCurrentUserId(data?.user?.id ?? "");
        }
      } catch { /* silent */ }
    }
    void fetchUserId();
  }, []);

  // Refresh all — reload list from DB, then re-discover tools for each enabled server
  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/mcp-servers");
      if (res.ok) {
        const data = (await res.json()) as McpServerRow[];
        setServers(data);

        // Trigger discover for all enabled servers in parallel
        const enabledIds = data.filter((s) => s.enabled).map((s) => s.id);
        if (enabledIds.length > 0) {
          setRefreshingIds(new Set(enabledIds));
          await Promise.allSettled(
            enabledIds.map(async (id) => {
              try {
                const discoverRes = await fetch(`/api/mcp-servers/${id}/discover`, { method: "POST" });
                if (discoverRes.ok) {
                  const updated = (await discoverRes.json()) as McpServerRow;
                  setServers((prev) => prev.map((s) => s.id === id ? updated : s));
                } else {
                  setServers((prev) => prev.map((s) => s.id === id ? { ...s, tools: [] } : s));
                }
              } catch {
                setServers((prev) => prev.map((s) => s.id === id ? { ...s, tools: [] } : s));
              }
            })
          );
          setRefreshingIds(new Set());
        }
      }
    } catch { /* silent */ }
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      setLoading(true);
      try {
        const [serversRes, credsRes] = await Promise.all([
          fetch("/api/mcp-servers"),
          fetch("/api/tools"),
        ]);
        if (!cancelled && serversRes.ok) {
          const data = (await serversRes.json()) as McpServerRow[];
          setServers(data);
        }
        if (!cancelled && credsRes.ok) {
          const toolsData = await credsRes.json();
          setCredentials(toolsData.apiCredentials ?? []);
        }
      } catch { /* silent */ }
      if (!cancelled) setLoading(false);
    }
    void init();
    return () => { cancelled = true; };
  }, []);

  // Dialog handlers

  function handleNewServer() {
    setEditingServer(undefined);
    setMarketPrefill(undefined);
    setDialogOpen(true);
  }

  function handleEditServer(server: McpServerRow) {
    setEditingServer(server);
    setMarketPrefill(undefined);
    setDialogOpen(true);
  }

  function handleInstallFromMarket(item: McpMarketItem) {
    setEditingServer(undefined);
    setMarketPrefill(item);
    setDialogOpen(true);
  }

  function handleDialogSuccess(server: McpServerRow) {
    if (editingServer) {
      // Update existing — then re-discover tools (URL/credential may have changed)
      setServers((prev) => prev.map((s) => s.id === server.id ? server : s));
    } else {
      // Add new
      setServers((prev) => [server, ...prev]);
      setActiveTab("installed");
    }
    void discoverTools(server.id);
  }

  /**
   * Select a server: navigate to its main panel. Tool selection is
   * handled inside that view as component state (no URL coupling),
   * so we always navigate to the same path regardless of whether
   * the server has tools — the page picks the first tool by default
   * and shows an empty state when there are none.
   */
  function handleSelectServer(server: McpServerRow) {
    router.push(`/mcp/test/${server.id}`);
  }

  // Discover tools

  async function discoverTools(serverId: string) {
    setRefreshingIds((prev) => new Set([...prev, serverId]));
    try {
      const res = await fetch(`/api/mcp-servers/${serverId}/discover`, { method: "POST" });
      if (res.ok) {
        const updated = (await res.json()) as McpServerRow;
        setServers((prev) => prev.map((s) => s.id === serverId ? updated : s));
      } else {
        // Discover failed — clear tools so icon turns red
        setServers((prev) => prev.map((s) => s.id === serverId ? { ...s, tools: [] } : s));
      }
    } catch {
      setServers((prev) => prev.map((s) => s.id === serverId ? { ...s, tools: [] } : s));
    }
    setRefreshingIds((prev) => {
      const next = new Set(prev);
      next.delete(serverId);
      return next;
    });
  }

  // Server operations

  async function handleToggleEnabled(server: McpServerRow, enabled: boolean) {
    setServers((prev) => prev.map((s) => s.id === server.id ? { ...s, enabled } : s));
    try {
      const res = await fetch(`/api/mcp-servers/${server.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        setServers((prev) => prev.map((s) => s.id === server.id ? { ...s, enabled: !enabled } : s));
      }
    } catch {
      setServers((prev) => prev.map((s) => s.id === server.id ? { ...s, enabled: !enabled } : s));
    }
  }

  async function handleToggleVisibility(server: McpServerRow, visibility: string) {
    const prevVis = server.visibility;
    setServers((prev) => prev.map((s) => s.id === server.id ? { ...s, visibility } : s));
    try {
      const res = await fetch(`/api/mcp-servers/${server.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility }),
      });
      if (!res.ok) {
        setServers((p) => p.map((s) => s.id === server.id ? { ...s, visibility: prevVis } : s));
      }
    } catch {
      setServers((p) => p.map((s) => s.id === server.id ? { ...s, visibility: prevVis } : s));
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget) return;
    const res = await fetch(`/api/mcp-servers/${deleteTarget.id}`, { method: "DELETE" });
    if (res.ok || res.status === 204) {
      setServers((prev) => prev.filter((s) => s.id !== deleteTarget.id));
    }
    setDeleteTarget(null);
  }

  // Groups & Sorting

  const { existingGroups, grouped: groupedServers } = useMemo(() => {
    return groupMcpServers(servers);
  }, [servers]);

  // Auto-expand group containing active server if it is currently collapsed
  useEffect(() => {
    if (!activeServerId) return;
    const activeServer = servers.find((s) => s.id === activeServerId);
    if (!activeServer) return;
    const groupName = activeServer.group?.trim() || (existingGroups.length > 0 ? "Ungrouped" : "");
    if (groupName && collapsedGroups.has(groupName)) {
      const next = new Set(collapsedGroups);
      next.delete(groupName);
      writeCollapsedGroups(next);
    }
  }, [activeServerId, servers, existingGroups, collapsedGroups, writeCollapsedGroups]);

  const sortedServers = useMemo(() => {
    return [...servers].sort((a, b) => alphabeticCompare(a.name, b.name));
  }, [servers]);

  const installedNames = useMemo(
    () => new Set(servers.map((s) => s.name.trim().toLowerCase())),
    [servers],
  );

  const filteredMarketItems = useMemo(
    () => filterMarketCatalog(MCP_MARKET_CATALOG, marketQuery),
    [marketQuery],
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <ServerFormDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onSuccess={handleDialogSuccess}
        editing={editingServer}
        prefill={marketPrefill}
        credentials={credentials}
        existingGroups={existingGroups}
      />

      {/* Header — tab strip + global actions on a single row (mirrors AgentPanel) */}
      <div className="flex items-stretch border-b bg-muted/40 pr-1.5" role="tablist" aria-label="MCP views">
        <McpTabButton
          label="Installed"
          count={servers.length}
          active={activeTab === "installed"}
          testId="mcp-tab-installed"
          onClick={() => setActiveTab("installed")}
        />
        <McpTabButton
          label="Market"
          count={MCP_MARKET_CATALOG.length}
          active={activeTab === "market"}
          testId="mcp-tab-market"
          onClick={() => setActiveTab("market")}
        />
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={handleNewServer}
            aria-label="New MCP server"
            title="New MCP server"
            data-testid="new-mcp-server-button"
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={refreshAll}
            disabled={loading}
            aria-label="Refresh all servers"
            title="Refresh all servers"
            data-testid="refresh-mcp-servers-button"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {activeTab === "market" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="border-b px-3 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={marketQuery}
                onChange={(e) => setMarketQuery(e.target.value)}
                placeholder="Search MCP market…"
                className="h-7 pl-7 text-xs"
                data-testid="mcp-market-search"
              />
            </div>
            {runtimeEnv?.isDesktop && runtimeEnv.runtimes.length > 0 && (
              <div
                className="mt-2 flex items-center gap-1"
                data-testid="mcp-market-runtime-env"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                  {runtimeEnv.runtimes.map((rt) => {
                    const tooltip = rt.available
                      ? `${rt.label}: ${rt.detail}`
                      : [
                          `${rt.label}: ${rt.detail}`,
                          rt.installHint,
                          rt.installCommand
                            ? `Click to copy: ${rt.installCommand}`
                            : undefined,
                        ]
                          .filter(Boolean)
                          .join("\n");
                    const canCopy = !rt.available && Boolean(rt.installCommand);
                    return (
                      <button
                        key={rt.id}
                        type="button"
                        disabled={!canCopy}
                        title={tooltip}
                        onClick={() => {
                          if (!rt.installCommand) return;
                          void navigator.clipboard
                            ?.writeText(rt.installCommand)
                            .then(() => {
                              toast.success(`Copied ${rt.label} install command`);
                            })
                            .catch(() => {
                              toast.info(rt.installCommand);
                            });
                        }}
                        className={cn(
                          "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] leading-none transition-colors",
                          rt.available
                            ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-border bg-muted/60 text-muted-foreground",
                          canCopy && "cursor-pointer hover:border-amber-500/40 hover:text-foreground",
                          !canCopy && "cursor-default",
                        )}
                        data-testid={`mcp-runtime-pill-${rt.id}`}
                      >
                        <span
                          className={cn(
                            "h-1.5 w-1.5 rounded-full",
                            rt.available ? "bg-emerald-500" : "bg-amber-500/70",
                          )}
                        />
                        <span>{rt.label}</span>
                      </button>
                    );
                  })}
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground"
                  disabled={runtimeEnvLoading}
                  onClick={() => void refreshRuntimeEnv()}
                  title="Re-check local runtimes"
                  aria-label="Re-check local runtimes"
                  data-testid="mcp-runtime-refresh"
                >
                  <RefreshCw
                    className={cn("h-3 w-3", runtimeEnvLoading && "animate-spin")}
                  />
                </Button>
              </div>
            )}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="divide-y divide-border/40">
              {filteredMarketItems.length === 0 ? (
                <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                  No matching MCP servers found.
                </p>
              ) : (
                filteredMarketItems.map((item) => {
                  const isInstalled = installedNames.has(item.name.trim().toLowerCase());
                  return (
                    <div
                      key={item.id}
                      data-testid={`mcp-market-item-${item.id}`}
                      className="flex items-start justify-between gap-2 px-3 py-2.5 hover:bg-muted/30"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {item.name}
                          </span>
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {item.category}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                          {item.description}
                        </p>
                      </div>
                      <span
                        className="shrink-0"
                        title={isInstalled ? "Installed" : "Install"}
                      >
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={isInstalled}
                          className={cn(
                            "h-6 w-6",
                            isInstalled
                              ? "text-emerald-600 opacity-100 dark:text-emerald-400"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => handleInstallFromMarket(item)}
                          aria-label={isInstalled ? "Installed" : `Install ${item.name}`}
                          data-testid={`mcp-market-install-${item.id}`}
                        >
                          {isInstalled ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="py-1">
            {loading && servers.length === 0 ? (
              <p className="px-4 py-4 text-xs text-muted-foreground">Loading…</p>
            ) : servers.length === 0 ? (
              <div className="px-4 py-4 text-xs text-muted-foreground">
                No MCP servers yet.{" "}
                <button
                  type="button"
                  className="cursor-pointer underline underline-offset-2 hover:text-foreground"
                  onClick={handleNewServer}
                >
                  Add one
                </button>
              </div>
            ) : groupedServers ? (
              <div>
                {groupedServers.map((group) => {
                  const isCollapsed = collapsedGroups.has(group.name);
                  return (
                    <div key={group.name} className="border-b border-border/40 last:border-b-0">
                      <McpGroupHeader
                        name={group.name}
                        count={group.servers.length}
                        collapsed={isCollapsed}
                        onToggle={() => toggleGroup(group.name)}
                      />
                      {!isCollapsed && (
                        <div className="ml-3 border-l border-border/40 pl-1">
                          {group.servers.map((server) => (
                            <ServerHeader
                              key={server.id}
                              active={server.id === activeServerId}
                              server={server}
                              isOwner={server.createdBy === currentUserId}
                              refreshing={refreshingIds.has(server.id)}
                              onSelect={() => handleSelectServer(server)}
                              onEdit={() => handleEditServer(server)}
                              onRefresh={() => discoverTools(server.id)}
                              onToggleEnabled={(enabled) => handleToggleEnabled(server, enabled)}
                              onToggleVisibility={(vis) => handleToggleVisibility(server, vis)}
                              onDelete={() => setDeleteTarget(server)}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div>
                {sortedServers.map((server) => (
                  <ServerHeader
                    key={server.id}
                    active={server.id === activeServerId}
                    server={server}
                    isOwner={server.createdBy === currentUserId}
                    refreshing={refreshingIds.has(server.id)}
                    onSelect={() => handleSelectServer(server)}
                    onEdit={() => handleEditServer(server)}
                    onRefresh={() => discoverTools(server.id)}
                    onToggleEnabled={(enabled) => handleToggleEnabled(server, enabled)}
                    onToggleVisibility={(vis) => handleToggleVisibility(server, vis)}
                    onDelete={() => setDeleteTarget(server)}
                  />
                ))}
              </div>
            )}
          </div>
        </ScrollArea>
      )}

        {/* ── Delete confirmation dialog ──────────────────────────────── */}
        <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete MCP server</AlertDialogTitle>
              <AlertDialogDescription>
                Permanently delete <strong>{deleteTarget?.name}</strong>? This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDeleteConfirm}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                data-testid="mcp-confirm-delete-button"
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
    </div>
  );
}
