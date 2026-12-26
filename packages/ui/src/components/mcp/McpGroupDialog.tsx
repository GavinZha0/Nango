// Modal dialog for creating / editing Virtual Tool Groups in ~/Nango/space/config/mcp.json.
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { McpServerConfig, ToolGroupConfig } from "@nango/shared";
import { ChevronDown, Loader2, Plus, Search, Trash2, X } from "lucide-react";
import { api, type McpDiscoveredToolDto } from "../../lib/api";

interface McpGroupDialogProps {
  existing?: ToolGroupConfig;
  servers: McpServerConfig[];
  onClose: () => void;
  onSaved: () => void;
}

interface MemberDraft {
  serverId: string;
  tools: string[];
}

export function McpGroupDialog({ existing, servers, onClose, onSaved }: McpGroupDialogProps) {
  const isEdit = Boolean(existing);
  const [id, setId] = useState(existing?.id ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [members, setMembers] = useState<MemberDraft[]>(() =>
    existing?.members.length
      ? existing.members.map((m) => ({
          serverId: m.serverId,
          tools: [...(m.tools ?? [])],
        }))
      : servers[0]
        ? [{ serverId: servers[0].id, tools: [] }]
        : [],
  );
  const [toolsByServer, setToolsByServer] = useState<Record<string, McpDiscoveredToolDto[]>>({});
  const [loadingServers, setLoadingServers] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [nameMissing, setNameMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  function loadServerTools(serverId: string) {
    if (!serverId || toolsByServer[serverId] || loadingServers[serverId]) return;
    setLoadingServers((prev) => ({ ...prev, [serverId]: true }));
    void api
      .discoverMcpServer(serverId)
      .then((snap) => {
        setToolsByServer((prev) => ({ ...prev, [serverId]: snap.tools }));
      })
      .catch(() => {
        setToolsByServer((prev) => ({ ...prev, [serverId]: [] }));
      })
      .finally(() => {
        setLoadingServers((prev) => ({ ...prev, [serverId]: false }));
      });
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const groupId = id.trim();
    if (!groupId) {
      setNameMissing(true);
      nameRef.current?.focus();
      return;
    }
    const cleanMembers = members
      .filter((m) => m.serverId.trim())
      .map((m) => ({
        serverId: m.serverId.trim(),
        ...(m.tools.length > 0 ? { tools: m.tools } : {}),
      }));

    setSaving(true);
    setError(null);
    try {
      await api.saveToolGroup(groupId, {
        description: description.trim(),
        members: cleanMembers,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save tool group");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-background shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold">
            {isEdit ? `Edit Tool Group (${existing?.id})` : "New Virtual Tool Group"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-3.5 px-5 py-4 text-xs"
        >
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">
              Name
              <span className="ml-0.5 text-destructive">*</span>
            </span>
            <input
              ref={nameRef}
              value={id}
              disabled={isEdit}
              onChange={(e) => {
                setId(e.target.value);
                if (nameMissing) setNameMissing(false);
              }}
              placeholder="unique id (e.g. cluster-inspect)"
              className={`w-full rounded-md border bg-card px-2.5 py-1.5 font-mono text-xs outline-none disabled:opacity-60 ${
                nameMissing ? "border-destructive ring-1 ring-destructive/40" : "border-border"
              }`}
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">Description</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Curated tools bundled for agents"
              className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
            />
          </label>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-muted-foreground">Server Members</span>
              <button
                type="button"
                disabled={servers.length === 0}
                onClick={() =>
                  setMembers((prev) => [...prev, { serverId: servers[0]?.id ?? "", tools: [] }])
                }
                className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                <Plus className="h-3 w-3" />
                <span>Add Member</span>
              </button>
            </div>

            {members.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-3 text-center text-muted-foreground">
                No MCP servers available to bind.
              </p>
            ) : (
              <div className="space-y-1.5">
                {members.map((m, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <select
                      value={m.serverId}
                      onChange={(e) => {
                        const nextServerId = e.target.value;
                        setMembers((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { serverId: nextServerId, tools: [] } : row,
                          ),
                        );
                      }}
                      className="w-2/5 rounded-md border border-border bg-card px-2 py-1.5 text-xs"
                    >
                      {servers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.id}
                        </option>
                      ))}
                    </select>
                    <ToolMultiSelect
                      serverId={m.serverId}
                      selected={m.tools}
                      available={toolsByServer[m.serverId]}
                      loading={Boolean(loadingServers[m.serverId])}
                      onOpen={() => loadServerTools(m.serverId)}
                      onChange={(nextTools) =>
                        setMembers((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, tools: nextTools } : row)),
                        )
                      }
                    />
                    <button
                      type="button"
                      title="Remove"
                      onClick={() => setMembers((prev) => prev.filter((_, i) => i !== idx))}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ToolMultiSelect({
  serverId,
  selected,
  available,
  loading,
  onOpen,
  onChange,
}: {
  serverId: string;
  selected: string[];
  available?: McpDiscoveredToolDto[];
  loading: boolean;
  onOpen: () => void;
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const selectedSet = new Set(selected);
  const discovered = available ?? [];
  const unknownSelected = selected.filter((name) => !discovered.some((t) => t.rawName === name));
  const options = [
    ...discovered.map((t) => ({ name: t.rawName, description: t.description })),
    ...unknownSelected.map((name) => ({ name, description: "" })),
  ];
  const filtered = query.trim()
    ? options.filter(
        (o) =>
          o.name.toLowerCase().includes(query.trim().toLowerCase()) ||
          o.description.toLowerCase().includes(query.trim().toLowerCase()),
      )
    : options;

  function toggle(toolName: string) {
    if (selectedSet.has(toolName)) {
      onChange(selected.filter((n) => n !== toolName));
    } else {
      onChange([...selected, toolName]);
    }
  }

  const label =
    selected.length === 0
      ? "All tools"
      : `${selected.length} tool${selected.length === 1 ? "" : "s"}`;

  return (
    <div ref={containerRef} className="relative min-w-0 flex-1">
      <button
        type="button"
        disabled={!serverId}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onOpen();
        }}
        className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left text-xs hover:bg-accent/40 disabled:opacity-50"
      >
        <span className={selected.length === 0 ? "text-muted-foreground" : "font-medium"}>
          {label}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute right-0 z-50 mt-1 w-72 rounded-lg border border-border bg-background p-1.5 shadow-xl">
          <div className="mb-1.5 flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1.5 left-2 h-3 w-3 text-muted-foreground" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search tools…"
                className="w-full rounded border border-border bg-card py-1 pr-2 pl-6 text-[11px]"
              />
            </div>
            {selected.length > 0 && (
              <button
                type="button"
                onClick={() => onChange([])}
                className="shrink-0 rounded px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                All
              </button>
            )}
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-4 text-[11px] text-muted-foreground">
              <Loader2 className="mr-1.5 h-3 w-3 animate-spin" /> Loading tools…
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">
              No tools found.
            </div>
          ) : (
            <div className="max-h-56 space-y-0.5 overflow-y-auto">
              {filtered.map((opt) => (
                <label
                  key={opt.name}
                  className="flex cursor-pointer items-start gap-2 rounded px-2 py-1 text-[11px] hover:bg-accent/60"
                >
                  <input
                    type="checkbox"
                    checked={selectedSet.has(opt.name)}
                    onChange={() => toggle(opt.name)}
                    className="mt-0.5 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-foreground">{opt.name}</div>
                    {opt.description && (
                      <div className="truncate text-[10px] text-muted-foreground">
                        {opt.description}
                      </div>
                    )}
                  </div>
                </label>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
