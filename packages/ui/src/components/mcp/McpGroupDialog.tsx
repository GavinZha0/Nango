// Modal dialog for creating / editing Virtual Tool Groups in ~/Nango/space/config/mcp.json.
import { useState, type FormEvent } from "react";
import type { McpServerConfig, ToolGroupConfig } from "@nango/shared";
import { Plus, Trash2, X } from "lucide-react";
import { api } from "../../lib/api";

interface McpGroupDialogProps {
  existing?: ToolGroupConfig;
  servers: McpServerConfig[];
  onClose: () => void;
  onSaved: () => void;
}

interface MemberDraft {
  serverId: string;
  toolsText: string;
}

export function McpGroupDialog({ existing, servers, onClose, onSaved }: McpGroupDialogProps) {
  const isEdit = Boolean(existing);
  const [id, setId] = useState(existing?.id ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [members, setMembers] = useState<MemberDraft[]>(() =>
    existing?.members.length
      ? existing.members.map((m) => ({
          serverId: m.serverId,
          toolsText: (m.tools ?? []).join(", "),
        }))
      : servers[0]
        ? [{ serverId: servers[0].id, toolsText: "" }]
        : [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const groupId = id.trim();
    if (!groupId) {
      setError("Group name is required");
      return;
    }
    const cleanMembers = members
      .filter((m) => m.serverId.trim())
      .map((m) => {
        const tools = m.toolsText
          .split(/[\n,]/)
          .map((t) => t.trim())
          .filter(Boolean);
        return {
          serverId: m.serverId.trim(),
          ...(tools.length > 0 ? { tools } : {}),
        };
      });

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

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 px-5 py-4 text-xs">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">Name *</span>
            <input
              value={id}
              disabled={isEdit}
              onChange={(e) => setId(e.target.value)}
              placeholder="unique id (e.g. cluster-inspect)"
              className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs disabled:opacity-60"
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
                  setMembers((prev) => [...prev, { serverId: servers[0]?.id ?? "", toolsText: "" }])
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
                      onChange={(e) =>
                        setMembers((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, serverId: e.target.value } : row,
                          ),
                        )
                      }
                      className="w-2/5 rounded-md border border-border bg-card px-2 py-1.5 text-xs"
                    >
                      {servers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.id}
                        </option>
                      ))}
                    </select>
                    <input
                      value={m.toolsText}
                      onChange={(e) =>
                        setMembers((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, toolsText: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder="All tools (or comma-separated names)"
                      className="min-w-0 flex-1 rounded-md border border-border bg-card px-2 py-1.5 font-mono text-xs"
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
