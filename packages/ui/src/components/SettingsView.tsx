// Grouped collapsible Settings page (V1 table layout with previous values, full width).
import { useEffect, useState, type FormEvent } from "react";
import type {
  ConfigEntrySpec,
  ConfigKey,
  ConfigValues,
  PublicCredentialRecord,
} from "@nango/shared";
import { ChevronDown, ChevronRight, RefreshCw, Save, Settings } from "lucide-react";
import { api } from "../lib/api";

const GROUP_LABELS: Record<string, string> = {
  agent: "Agent",
  host: "Host",
  mcp: "MCP",
};

function formatGroupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group.charAt(0).toUpperCase() + group.slice(1);
}

function formatDisplayValue(
  key: ConfigKey,
  val: string | number | boolean | undefined,
  llmCreds: PublicCredentialRecord[],
): string {
  if (val === undefined || val === "") return "—";
  if (key === "agent.default_credential_id") {
    const match = llmCreds.find((c) => c.id === val);
    return match ? `${match.name} (${match.provider})` : String(val);
  }
  return String(val);
}

export function SettingsView() {
  const [values, setValues] = useState<ConfigValues | null>(null);
  const [savedValues, setSavedValues] = useState<ConfigValues | null>(null);
  const [previousValues, setPreviousValues] = useState<Partial<ConfigValues>>({});
  const [defaults, setDefaults] = useState<Record<ConfigKey, Omit<ConfigEntrySpec, "key">> | null>(
    null,
  );
  const [llmCreds, setLlmCreds] = useState<PublicCredentialRecord[]>([]);
  const [openGroups, setOpenGroups] = useState<Set<string>>(
    () => new Set(["agent", "host", "mcp"]),
  );
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setError(null);
    const [cfg, creds] = await Promise.all([api.getConfig(), api.listCredentials()]);
    setValues(cfg.values);
    setSavedValues(cfg.values);
    setPreviousValues(cfg.previousValues ?? {});
    setDefaults(cfg.defaults);
    setLlmCreds(creds.items.filter((c) => c.serviceType === "llm"));
  }

  useEffect(() => {
    let active = true;
    Promise.all([api.getConfig(), api.listCredentials()]).then(([cfg, creds]) => {
      if (!active) return;
      setValues(cfg.values);
      setSavedValues(cfg.values);
      setPreviousValues(cfg.previousValues ?? {});
      setDefaults(cfg.defaults);
      setLlmCreds(creds.items.filter((c) => c.serviceType === "llm"));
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
    if (!values) return;
    setError(null);
    setSavedMsg(null);
    try {
      const res = await api.patchConfig(values);
      setValues(res.values);
      setSavedValues(res.values);
      setPreviousValues(res.previousValues ?? {});
      setSavedMsg("Settings saved to ~/NangoSpace/config/settings.yaml");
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
    <main className="flex-1 overflow-y-auto p-6">
      <form onSubmit={handleSave} className="w-full space-y-5">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <Settings className="h-5 w-5 text-indigo-400" />
            <div>
              <h1 className="text-lg font-semibold leading-tight">Settings</h1>
              <p className="text-xs text-muted-foreground">
                Persisted to <code className="font-mono">~/NangoSpace/config/settings.yaml</code>
              </p>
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
            <button
              type="submit"
              className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Save className="h-3.5 w-3.5" />
              <span>Save Settings{dirtyCount > 0 ? ` (${dirtyCount})` : ""}</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}
        {savedMsg && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-400">
            {savedMsg}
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
                              {key === "agent.default_credential_id" ? (
                                <select
                                  id={`cfg_${key}`}
                                  value={String(val)}
                                  onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                                  className="w-full rounded-md border border-input bg-background px-2.5 py-1 text-xs outline-none"
                                >
                                  <option value="">(None — Local Echo Mode)</option>
                                  {llmCreds.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {c.name} ({c.provider})
                                    </option>
                                  ))}
                                </select>
                              ) : spec.valueType === "boolean" ? (
                                <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                                  <input
                                    id={`cfg_${key}`}
                                    type="checkbox"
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
                                  value={String(val)}
                                  onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                                  className="w-full rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none"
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
                                  min={1}
                                  value={Number(val)}
                                  onChange={(e) =>
                                    setValues({ ...values, [key]: Number(e.target.value) })
                                  }
                                  className="w-28 rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none"
                                />
                              ) : (
                                <input
                                  id={`cfg_${key}`}
                                  type="text"
                                  value={String(val)}
                                  onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                                  className="w-full rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none"
                                />
                              )}
                            </td>
                            <td className="break-all px-3 py-2.5 align-top font-mono text-[11px] text-muted-foreground">
                              {showPrev ? formatDisplayValue(key, prevVal, llmCreds) : "—"}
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
