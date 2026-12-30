import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { PublicUserRecord, UserRole } from "@nango/shared";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  UserCog,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { MISSING_FIELD_CLASS, useRequiredFields } from "../lib/form";
import { useWorkbenchStore } from "../store/workbench";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";
import { RequiredStar } from "./shared/RequiredStar";

type SortColumn = "name" | "role" | "status";
type SortDirection = "asc" | "desc";

function userStatusRank(u: PublicUserRecord): string {
  if (u.disabled) return "Disabled";
  if (u.mustChangePassword) return "Temp Password";
  return "Active";
}

function formatCreatedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function UsersView() {
  const currentUser = useWorkbenchStore((s) => s.currentUser);
  const isAdmin = currentUser?.role === "admin";

  const [users, setUsers] = useState<PublicUserRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sortColumn, setSortColumn] = useState<SortColumn>("name");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Add User modal state
  const [showAddUser, setShowAddUser] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [newName, setNewName] = useState("");
  const [newTempPass, setNewTempPass] = useState("");
  const [newRole, setNewRole] = useState<UserRole>("member");
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const { missingFields, setMissingFields, clearMissing } = useRequiredFields();
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);

  // Reset Password confirm + generated result modal state
  const [resetTarget, setResetTarget] = useState<PublicUserRecord | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetResult, setResetResult] = useState<{
    user: PublicUserRecord;
    tempPassword: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<PublicUserRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    setError(null);
    setLoading(true);
    try {
      const res = await api.listUsers();
      setUsers(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load users");
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    api
      .listUsers()
      .then((res) => {
        if (!active) return;
        setUsers(res.items);
        setError(null);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Failed to load users");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isAdmin]);

  function handleSort(col: SortColumn) {
    if (sortColumn === col) {
      setSortDirection((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortColumn(col);
      setSortDirection("asc");
    }
  }

  const sortedUsers = useMemo(() => {
    return [...users].sort((a, b) => {
      let cmp = 0;
      if (sortColumn === "name") {
        cmp = a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
      } else if (sortColumn === "role") {
        cmp = a.role.localeCompare(b.role);
      } else {
        cmp = userStatusRank(a).localeCompare(userStatusRank(b));
      }
      if (cmp === 0) {
        cmp = a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
      }
      return sortDirection === "asc" ? cmp : -cmp;
    });
  }, [users, sortColumn, sortDirection]);

  function openAddModal() {
    setNewEmail("");
    setNewName("");
    setNewTempPass("");
    setNewRole("member");
    setAddError(null);
    setMissingFields(new Set());
    setShowAddUser(true);
  }

  async function handleAddUser(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    const missing = new Set<string>();
    if (!newEmail.trim()) missing.add("email");
    if (!newName.trim()) missing.add("name");
    if (!newTempPass) missing.add("tempPassword");
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("email")) emailRef.current?.focus();
      else if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("tempPassword")) passRef.current?.focus();
      return;
    }
    setAdding(true);
    try {
      const res = await api.createUser({
        email: newEmail.trim(),
        displayName: newName.trim(),
        tempPassword: newTempPass,
        role: newRole,
      });
      setUsers((prev) => [...prev, res.item]);
      setShowAddUser(false);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : "Failed to create user");
    } finally {
      setAdding(false);
    }
  }

  async function handleRoleChange(u: PublicUserRecord, role: UserRole) {
    if (role === u.role) return;
    setError(null);
    setBusyUserId(u.userId);
    try {
      const res = await api.updateUser(u.userId, { role });
      setUsers((prev) => prev.map((item) => (item.userId === res.item.userId ? res.item : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update role");
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleToggleDisabled(u: PublicUserRecord) {
    setError(null);
    setBusyUserId(u.userId);
    try {
      const res = await api.updateUser(u.userId, { disabled: !u.disabled });
      setUsers((prev) => prev.map((item) => (item.userId === res.item.userId ? res.item : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update user");
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleConfirmResetPassword() {
    if (!resetTarget) return;
    setResetError(null);
    setResetting(true);
    try {
      const res = await api.resetUserPassword(resetTarget.userId);
      setUsers((prev) => prev.map((item) => (item.userId === res.item.userId ? res.item : item)));
      setResetTarget(null);
      setCopied(false);
      setResetResult({ user: res.item, tempPassword: res.tempPassword });
    } catch (err) {
      setResetError(err instanceof Error ? err.message : "Failed to reset password");
    } finally {
      setResetting(false);
    }
  }

  async function handleCopyTempPassword() {
    if (!resetResult) return;
    try {
      await navigator.clipboard.writeText(resetResult.tempPassword);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API may be unavailable in non-HTTPS contexts; text remains selectable.
    }
  }

  async function handleDeleteUser() {
    if (!deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteUser(deleteTarget.userId);
      setUsers((prev) => prev.filter((u) => u.userId !== deleteTarget.userId));
      setDeleteTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete user");
    } finally {
      setDeleting(false);
    }
  }

  if (!isAdmin) {
    return (
      <main className="flex flex-1 items-center justify-center p-6">
        <div className="flex max-w-sm flex-col items-center gap-2 rounded-xl border border-border bg-card p-6 text-center">
          <ShieldAlert className="h-6 w-6 text-muted-foreground" />
          <h1 className="text-sm font-semibold">Admin Access Required</h1>
          <p className="text-xs text-muted-foreground">
            Only administrators can view and manage team user accounts.
          </p>
        </div>
      </main>
    );
  }

  const renderSortIcon = (col: SortColumn) => {
    if (sortColumn !== col) return null;
    return sortDirection === "asc" ? (
      <ArrowUp className="inline h-3 w-3 ml-1" />
    ) : (
      <ArrowDown className="inline h-3 w-3 ml-1" />
    );
  };

  return (
    <main className="flex-1 overflow-y-auto p-6">
      <div className="w-full space-y-5">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <UserCog className="h-5 w-5 text-indigo-400" />
            <h1 className="text-lg font-semibold leading-tight">Users</h1>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {users.length}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadUsers()}
              className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={openAddModal}
              className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add User</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="px-4 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort("name")}
                    className="inline-flex items-center uppercase hover:text-foreground"
                  >
                    Name
                    {renderSortIcon("name")}
                  </button>
                </th>
                <th className="px-4 py-2.5 font-medium">Email</th>
                <th className="px-4 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort("role")}
                    className="inline-flex items-center uppercase hover:text-foreground"
                  >
                    Role
                    {renderSortIcon("role")}
                  </button>
                </th>
                <th className="px-4 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => handleSort("status")}
                    className="inline-flex items-center uppercase hover:text-foreground"
                  >
                    Status
                    {renderSortIcon("status")}
                  </button>
                </th>
                <th className="px-4 py-2.5 font-medium">Created</th>
                <th className="px-4 py-2.5 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {loading && users.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                    Loading users…
                  </td>
                </tr>
              ) : sortedUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                    No users found.
                  </td>
                </tr>
              ) : (
                sortedUsers.map((u) => {
                  const isSelf = u.userId === currentUser?.userId;
                  const isBusy = busyUserId === u.userId;
                  return (
                    <tr key={u.userId} className="hover:bg-accent/30">
                      <td className="px-4 py-2.5 font-medium">
                        {u.displayName}
                        {isSelf && (
                          <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">
                            (you)
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-muted-foreground">{u.email}</td>
                      <td className="px-4 py-2.5">
                        {isSelf ? (
                          <span className="inline-flex rounded bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-400">
                            {u.role === "admin" ? "Admin" : "Member"}
                          </span>
                        ) : (
                          <select
                            aria-label={`Role for ${u.email}`}
                            value={u.role}
                            disabled={isBusy}
                            onChange={(e) => void handleRoleChange(u, e.target.value as UserRole)}
                            className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium outline-none hover:border-indigo-400/60 focus:border-indigo-400 disabled:opacity-50"
                          >
                            <option value="member">Member</option>
                            <option value="admin">Admin</option>
                          </select>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-[11px]">
                        {u.disabled ? (
                          <span className="text-destructive">Disabled</span>
                        ) : u.mustChangePassword ? (
                          <span className="text-amber-400">Temp Password</span>
                        ) : (
                          <span className="text-emerald-400">Active</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {formatCreatedDate(u.createdAt)}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {isSelf ? (
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              title="Reset Password"
                              disabled={isBusy}
                              onClick={() => {
                                setResetError(null);
                                setResetTarget(u);
                              }}
                              className="rounded border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                            >
                              <KeyRound className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleDisabled(u)}
                              className="rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                            >
                              {u.disabled ? "Enable" : "Disable"}
                            </button>
                            <button
                              type="button"
                              title="Delete"
                              disabled={isBusy}
                              onClick={() => setDeleteTarget(u)}
                              className="rounded border border-border p-1 text-muted-foreground hover:border-destructive/50 hover:text-destructive disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add User Modal */}
      {showAddUser && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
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
                  Email
                  <RequiredStar />
                </label>
                <input
                  ref={emailRef}
                  id="new_user_email"
                  type="email"
                  placeholder="member@example.com"
                  value={newEmail}
                  onChange={(e) => {
                    setNewEmail(e.target.value);
                    clearMissing("email");
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    missingFields.has("email") ? MISSING_FIELD_CLASS : "border-input"
                  }`}
                />
              </div>
              <div>
                <label className="mb-1 block font-medium" htmlFor="new_user_name">
                  Name
                  <RequiredStar />
                </label>
                <input
                  ref={nameRef}
                  id="new_user_name"
                  type="text"
                  placeholder="Jane Doe"
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    clearMissing("name");
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    missingFields.has("name") ? MISSING_FIELD_CLASS : "border-input"
                  }`}
                />
              </div>
              <div>
                <label className="mb-1 block font-medium" htmlFor="new_user_pass">
                  Temporary Password
                  <RequiredStar />
                </label>
                <input
                  ref={passRef}
                  id="new_user_pass"
                  type="password"
                  placeholder="At least 6 characters"
                  value={newTempPass}
                  onChange={(e) => {
                    setNewTempPass(e.target.value);
                    clearMissing("tempPassword");
                  }}
                  className={`w-full rounded-md border bg-background px-3 py-1.5 outline-none ${
                    missingFields.has("tempPassword") ? MISSING_FIELD_CLASS : "border-input"
                  }`}
                />
              </div>
              <div>
                <span className="mb-1 block font-medium">Role</span>
                <div className="grid grid-cols-2 gap-1 rounded-md border border-border bg-muted p-1">
                  {(["member", "admin"] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setNewRole(r)}
                      className={`rounded py-1.5 text-xs font-medium transition ${
                        newRole === r
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {r === "admin" ? "Admin" : "Member"}
                    </button>
                  ))}
                </div>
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
                  disabled={adding}
                  className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset Password Confirm Modal */}
      {resetTarget && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md rounded-xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="text-sm font-semibold">Reset Password</h3>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-5 text-xs">
              <p className="leading-relaxed text-muted-foreground">
                Generate a temporary password for{" "}
                <span className="font-medium text-foreground">{resetTarget.displayName}</span> (
                <span className="font-mono text-foreground">{resetTarget.email}</span>)? Their
                existing sessions will be revoked and they will be required to set a new password on
                next sign-in.
              </p>
              {resetError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  {resetError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={resetting}
                  onClick={() => setResetTarget(null)}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={resetting}
                  onClick={() => void handleConfirmResetPassword()}
                  className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {resetting ? "Resetting…" : "Reset Password"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Generated Temporary Password Modal */}
      {resetResult && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md rounded-xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="text-sm font-semibold">Temporary Password Generated</h3>
              <button
                type="button"
                onClick={() => setResetResult(null)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-5 text-xs">
              <p className="leading-relaxed text-muted-foreground">
                Share this temporary password with{" "}
                <span className="font-medium text-foreground">{resetResult.user.displayName}</span>.
                It will not be shown again, and they must change it on next sign-in.
              </p>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/60 px-3.5 py-2.5">
                <span
                  data-testid="generated-temp-password"
                  className="select-all font-mono text-sm tracking-wider text-foreground"
                >
                  {resetResult.tempPassword}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyTempPassword()}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium hover:bg-accent"
                >
                  {copied ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setResetResult(null)}
                  className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500"
                >
                  Done
                </button>
              </div>
            </div>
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
