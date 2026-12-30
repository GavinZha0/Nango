// Grouped collapsible Settings page + Admin User Management.
import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  ConfigEntrySpec,
  ConfigKey,
  ConfigValues,
  PublicUserRecord,
  UserRole,
} from "@nango/shared";
import {
  ChevronDown,
  ChevronRight,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Settings,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { useWorkbenchStore } from "../store/workbench";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";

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

  // Admin user management state
  const [users, setUsers] = useState<PublicUserRecord[]>([]);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [showAddUser, setShowAddUser] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [newName, setNewName] = useState("");
  const [newTempPass, setNewTempPass] = useState("");
  const [newRole, setNewRole] = useState<UserRole>("member");
  const [addMissing, setAddMissing] = useState<Set<string>>(() => new Set());
  const [addError, setAddError] = useState<string | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);

  const [resetTarget, setResetTarget] = useState<PublicUserRecord | null>(null);
  const [resetPass, setResetPass] = useState("");
  const [resetMissing, setResetMissing] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const resetPassRef = useRef<HTMLInputElement>(null);

  const [deleteTarget, setDeleteTarget] = useState<PublicUserRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function refresh() {
    setError(null);
    const cfg = await api.getConfig();
    setValues(cfg.values);
    setSavedValues(cfg.values);
    setPreviousValues(cfg.previousValues ?? {});
    setDefaults(cfg.defaults);
    if (isAdmin) {
      const u = await api.listUsers();
      setUsers(u.items);
    }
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
    if (isAdmin) {
      api
        .listUsers()
        .then((res) => {
          if (active) setUsers(res.items);
        })
        .catch((err) => {
          if (active) setUsersError(err instanceof Error ? err.message : "Failed to load users");
        });
    }
    return () => {
      active = false;
    };
  }, [isAdmin]);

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

  async function handleAddUser(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    const missing = new Set<string>();
    if (!newEmail.trim()) missing.add("email");
    if (!newName.trim()) missing.add("name");
    if (!newTempPass) missing.add("tempPassword");
    if (missing.size > 0) {
      setAddMissing(missing);
      if (missing.has("email")) emailRef.current?.focus();
      else if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("tempPassword")) passRef.current?.focus();
      return;
    }
    try {
      const res = await api.createUser({
        email: newEmail.trim(),
        displayName: newName.trim(),
        tempPassword: newTempPass,
        role: newRole,
      });
      setUsers((prev) => [...prev, res.item]);
      setShowAddUser(false);
      setNewEmail("");
      setNewName("");
      setNewTempPass("");
      setNewRole("member");
      setAddMissing(new Set());
    } catch (err) {
      setAddError(err instanceof Error ? err.message : "Failed to create user");
    }
  }

  async function handleResetPassword(e: FormEvent) {
    e.preventDefault();
    if (!resetTarget) return;
    setResetError(null);
    if (!resetPass) {
      setResetMissing(true);
      resetPassRef.current?.focus();
      return;
    }
    try {
      const res = await api.resetUserPassword(resetTarget.userId, resetPass);
      setUsers((prev) => prev.map((u) => (u.userId === res.item.userId ? res.item : u)));
      setResetTarget(null);
      setResetPass("");
      setResetMissing(false);
    } catch (err) {
      setResetError(err instanceof Error ? err.message : "Failed to reset password");
    }
  }

  async function handleToggleDisabled(u: PublicUserRecord) {
    setUsersError(null);
    try {
      const res = await api.updateUser(u.userId, { disabled: !u.disabled });
      setUsers((prev) => prev.map((item) => (item.userId === res.item.userId ? res.item : item)));
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : "Failed to update user");
    }
  }

  async function handleDeleteUser() {
    if (!deleteTarget) return;
    setDeleting(true);
    setUsersError(null);
    try {
      await api.deleteUser(deleteTarget.userId);
      setUsers((prev) => prev.filter((u) => u.userId !== deleteTarget.userId));
      setDeleteTarget(null);
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : "Failed to delete user");
    } finally {
      setDeleting(false);
    }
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

      {/* Admin-only Team Users Management */}
      {isAdmin && (
        <section className="space-y-4">
          <div className="flex items-center justify-between border-b border-border pb-3">
            <div className="flex items-center gap-2.5">
              <Users className="h-5 w-5 text-indigo-400" />
              <h2 className="text-base font-semibold">Users</h2>
            </div>
            <button
              type="button"
              onClick={() => {
                setAddError(null);
                setAddMissing(new Set());
                setShowAddUser(true);
              }}
              className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add User</span>
            </button>
          </div>

          {usersError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {usersError}
            </div>
          )}

          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">Email</th>
                  <th className="px-3.5 py-2.5 font-medium">Name</th>
                  <th className="px-3.5 py-2.5 font-medium">Role</th>
                  <th className="px-3.5 py-2.5 font-medium">Status</th>
                  <th className="px-3.5 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {users.map((u) => {
                  const isSelf = u.userId === currentUser?.userId;
                  return (
                    <tr key={u.userId} className="hover:bg-accent/30">
                      <td className="px-3.5 py-2.5 font-mono">{u.email}</td>
                      <td className="px-3.5 py-2.5 font-medium">
                        {u.displayName}
                        {isSelf && (
                          <span className="ml-1.5 text-[10px] text-muted-foreground">(you)</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5">
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase">
                          {u.role}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5 text-[11px]">
                        {u.disabled ? (
                          <span className="text-destructive">Disabled</span>
                        ) : u.mustChangePassword ? (
                          <span className="text-amber-400">Temp Password</span>
                        ) : (
                          <span className="text-emerald-400">Active</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            title="Reset Password"
                            onClick={() => {
                              setResetTarget(u);
                              setResetPass("");
                              setResetMissing(false);
                              setResetError(null);
                            }}
                            className="rounded border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </button>
                          {!isSelf && (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleToggleDisabled(u)}
                                className="rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                              >
                                {u.disabled ? "Enable" : "Disable"}
                              </button>
                              <button
                                type="button"
                                title="Delete"
                                onClick={() => setDeleteTarget(u)}
                                className="rounded border border-border p-1 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Add User Modal */}
      {showAddUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="text-sm font-semibold">Add User</h3>
              <button
                type="button"
                onClick={() => setShowAddUser(false)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form noValidate onSubmit={handleAddUser} className="space-y-4 p-5 text-xs">
              <div>
                <label className="mb-1 block font-medium" htmlFor="new_user_email">
                  Email<span className="ml-0.5 text-destructive">*</span>
                </label>
                <input
                  ref={emailRef}
                  id="new_user_email"
                  type="email"
                  value={newEmail}
                  onChange={(e) => {
                    setNewEmail(e.target.value);
                    setAddMissing((p) => {
                      const n = new Set(p);
                      n.delete("email");
                      return n;
                    });
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    addMissing.has("email")
                      ? "border-destructive ring-1 ring-destructive/40"
                      : "border-input"
                  }`}
                />
              </div>
              <div>
                <label className="mb-1 block font-medium" htmlFor="new_user_name">
                  Name<span className="ml-0.5 text-destructive">*</span>
                </label>
                <input
                  ref={nameRef}
                  id="new_user_name"
                  type="text"
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    setAddMissing((p) => {
                      const n = new Set(p);
                      n.delete("name");
                      return n;
                    });
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    addMissing.has("name")
                      ? "border-destructive ring-1 ring-destructive/40"
                      : "border-input"
                  }`}
                />
              </div>
              <div>
                <label className="mb-1 block font-medium" htmlFor="new_user_pass">
                  Temporary Password<span className="ml-0.5 text-destructive">*</span>
                </label>
                <input
                  ref={passRef}
                  id="new_user_pass"
                  type="password"
                  value={newTempPass}
                  onChange={(e) => {
                    setNewTempPass(e.target.value);
                    setAddMissing((p) => {
                      const n = new Set(p);
                      n.delete("tempPassword");
                      return n;
                    });
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    addMissing.has("tempPassword")
                      ? "border-destructive ring-1 ring-destructive/40"
                      : "border-input"
                  }`}
                />
              </div>
              <div>
                <label className="mb-1 block font-medium" htmlFor="new_user_role">
                  Role
                </label>
                <select
                  id="new_user_role"
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as UserRole)}
                  className="w-full rounded-md border border-input bg-background px-3 py-1.5 outline-none"
                >
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
              </div>
              {addError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  {addError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddUser(false)}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset Password Modal */}
      {resetTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="text-sm font-semibold">Reset Password — {resetTarget.email}</h3>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form noValidate onSubmit={handleResetPassword} className="space-y-4 p-5 text-xs">
              <div>
                <label className="mb-1 block font-medium" htmlFor="reset_temp_pass">
                  Temporary Password<span className="ml-0.5 text-destructive">*</span>
                </label>
                <input
                  ref={resetPassRef}
                  id="reset_temp_pass"
                  type="password"
                  value={resetPass}
                  onChange={(e) => {
                    setResetPass(e.target.value);
                    setResetMissing(false);
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    resetMissing ? "border-destructive ring-1 ring-destructive/40" : "border-input"
                  }`}
                />
              </div>
              {resetError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  {resetError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setResetTarget(null)}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <DeleteConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete User"
        description={
          <>
            Are you sure you want to delete{" "}
            <span className="font-mono font-medium text-foreground">{deleteTarget?.email}</span>?
            This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDeleteUser()}
      />
    </main>
  );
}
