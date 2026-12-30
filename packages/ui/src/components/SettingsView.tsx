// Grouped collapsible Settings page.
import { useEffect, useState, type FormEvent } from "react";
import type { ConfigEntrySpec, ConfigKey, ConfigValues } from "@nango/shared";
import { ChevronDown, ChevronRight, RefreshCw, Save, Settings } from "lucide-react";
import { api } from "../lib/api";
import { useWorkbenchStore } from "../store/workbench";

const GROUP_LABELS: Record<string, string> = {
  host: "Host",
  mcp: "MCP",
};

function formatGroupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group.charAt(0).toUpperCase() + group.slice(1);
}

function formatDisplayValue(val: string | number | boolean | undefined): string {
  if (val === undefined || val === "") return "—";
  return String(val);
}

export function SettingsView() {
  const currentUser = useWorkbenchStore((s) => s.currentUser);
  const isAdmin = currentUser?.role === "admin";

  const [values, setValues] = useState<ConfigValues | null>(null);
  const [savedValues, setSavedValues] = useState<ConfigValues | null>(null);
  const [previousValues, setPreviousValues] = useState<Partial<ConfigValues>>({});
  const [defaults, setDefaults] = useState<Record<ConfigKey, Omit<ConfigEntrySpec, "key">> | null>(
    null,
  );
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set(["host", "mcp"]));
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setError(null);
    const cfg = await api.getConfig();
    setValues(cfg.values);
    setSavedValues(cfg.values);
    setPreviousValues(cfg.previousValues ?? {});
    setDefaults(cfg.defaults);
  }

  useEffect(() => {
    let active = true;
    api.getConfig().then((cfg) => {
      if (!active) return;
      setValues(cfg.values);
      setSavedValues(cfg.values);
      setPreviousValues(cfg.previousValues ?? {});
      setDefaults(cfg.defaults);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!values || !defaults) {
    return <main className="flex-1 p-6 text-xs text-muted-foreground">Loading settings…</main>;
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!values || !isAdmin) return;
    setError(null);
    try {
      const res = await api.patchConfig(values);
      setValues(res.values);
      setSavedValues(res.values);
      setPreviousValues(res.previousValues ?? {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save settings");
    }
  }

  function toggleGroup(group: string) {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }

  const keys = Object.keys(defaults) as ConfigKey[];
  const grouped = new Map<string, ConfigKey[]>();
  for (const key of keys) {
    const group = key.split(".")[0] ?? "other";
    const list = grouped.get(group) ?? [];
    list.push(key);
    grouped.set(group, list);
  }

  const dirtyCount = savedValues ? keys.filter((k) => values[k] !== savedValues[k]).length : 0;

  return (
    <main className="flex-1 overflow-y-auto p-6 space-y-8">
      <form onSubmit={handleSave} noValidate className="w-full space-y-5">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <Settings className="h-5 w-5 text-indigo-400" />
            <div>
              <h1 className="text-lg font-semibold leading-tight">Settings</h1>
              {!isAdmin && (
                <p className="text-[11px] text-muted-foreground">
                  Read-only — only admins can modify server settings.
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Refresh</span>
            </button>
            {isAdmin && (
              <button
                type="submit"
                className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                <Save className="h-3.5 w-3.5" />
                <span>Save{dirtyCount > 0 ? ` (${dirtyCount})` : ""}</span>
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {/* Grouped collapsible config table */}
        <div className="overflow-hidden rounded-lg border border-border bg-card divide-y divide-border">
          {[...grouped.entries()].map(([group, groupKeys]) => {
            const isOpen = openGroups.has(group);
            return (
              <div key={group}>
                <button
                  type="button"
                  onClick={() => toggleGroup(group)}
                  className="flex w-full items-center gap-2 bg-muted/40 px-4 py-2.5 text-left text-xs font-semibold hover:bg-muted/70"
                >
                  {isOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                  )}
                  <span>{formatGroupLabel(group)}</span>
                  <span className="rounded-full bg-muted px-2 py-0.2 text-[10px] font-normal text-muted-foreground">
                    {groupKeys.length}
                  </span>
                </button>

                {isOpen && (
                  <table className="w-full table-fixed text-left text-xs">
                    <thead className="border-y border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                      <tr>
                        <th className="w-[24%] px-4 py-2 font-medium">Key</th>
                        <th className="w-[8%] px-3 py-2 font-medium">Type</th>
                        <th className="w-[28%] px-3 py-2 font-medium">Value</th>
                        <th className="w-[14%] px-3 py-2 font-medium">Previous</th>
                        <th className="px-3 py-2 font-medium">Description</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {groupKeys.map((key) => {
                        const spec = defaults[key];
                        const val = values[key];
                        const savedVal = savedValues?.[key];
                        const isDirty = savedVal !== undefined && val !== savedVal;
                        const prevVal = isDirty ? savedVal : previousValues[key];
                        const showPrev = prevVal !== undefined && prevVal !== val;
                        return (
                          <tr key={key} className="hover:bg-accent/20">
                            <td className="break-words px-4 py-2.5 align-top font-mono font-medium">
                              <label htmlFor={`cfg_${key}`}>{key}</label>
                            </td>
                            <td className="px-3 py-2.5 align-top">
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                {spec.options ? "enum" : spec.valueType}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 align-top">
                              {spec.valueType === "boolean" ? (
                                <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                                  <input
                                    id={`cfg_${key}`}
                                    type="checkbox"
                                    disabled={!isAdmin}
                                    checked={Boolean(val)}
                                    onChange={(e) =>
                                      setValues({ ...values, [key]: e.target.checked })
                                    }
                                  />
                                  <span>{val ? "Enabled" : "Disabled"}</span>
                                </label>
                              ) : spec.options ? (
                                <select
                                  id={`cfg_${key}`}
                                  disabled={!isAdmin}
                                  value={String(val)}
                                  onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                                  className="w-full rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none disabled:opacity-60"
                                >
                                  {spec.options.map((o) => (
                                    <option key={o} value={o}>
                                      {o}
                                    </option>
                                  ))}
                                </select>
                              ) : spec.valueType === "number" ? (
                                <input
                                  id={`cfg_${key}`}
                                  type="number"
                                  min={0}
                                  disabled={!isAdmin}
                                  value={Number(val)}
                                  onChange={(e) =>
                                    setValues({ ...values, [key]: Number(e.target.value) })
                                  }
                                  className="w-28 rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none disabled:opacity-60"
                                />
                              ) : (
                                <input
                                  id={`cfg_${key}`}
                                  type="text"
                                  disabled={!isAdmin}
                                  value={String(val)}
                                  onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                                  className="w-full rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none disabled:opacity-60"
                                />
                              )}
                            </td>
                            <td className="break-all px-3 py-2.5 align-top font-mono text-[11px] text-muted-foreground">
                              {showPrev ? formatDisplayValue(prevVal) : "—"}
                            </td>
                            <td className="break-words px-3 py-2.5 align-top text-[11px] text-muted-foreground">
                              {spec.description}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      </form>
    </main>
  );
}
