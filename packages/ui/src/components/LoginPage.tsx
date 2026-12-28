import { useState, type FormEvent } from "react";
import type { PublicUserRecord } from "@nango/shared";
import { KeyRound, Lock, ShieldCheck } from "lucide-react";
import { api, getLastUsername, setLastUsername } from "../lib/api";

interface LoginPageProps {
  initialized: boolean;
  mustChangePassword?: boolean;
  initialEmail?: string;
  onAuthenticated: (user: PublicUserRecord) => void;
  onLogout?: () => void;
}

export function LoginPage({
  initialized,
  mustChangePassword = false,
  initialEmail,
  onAuthenticated,
  onLogout,
}: LoginPageProps) {
  const [email, setEmail] = useState(() => initialEmail?.trim() || getLastUsername() || "");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (mustChangePassword) {
      if (newPassword !== confirm) {
        setError("New passwords do not match");
        return;
      }
      setSubmitting(true);
      try {
        const res = await api.authChangePassword(password, newPassword);
        onAuthenticated(res.user);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to change password");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!initialized && password !== confirm) {
      setError("Passwords do not match");
      return;
    }
    setSubmitting(true);
    try {
      if (initialized) {
        const res = await api.authLogin(email.trim(), password);
        setLastUsername(res.user.email);
        onAuthenticated(res.user);
      } else {
        const res = await api.authSetup(email.trim(), displayName.trim(), password);
        setLastUsername(res.user.email);
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen w-full bg-[#0f1117] text-white">
      {/* Left hero panel — preserves Nango v1 visual identity */}
      <div className="relative hidden flex-shrink-0 flex-col xl:flex xl:w-[52%]">
        <div className="absolute inset-0 bg-gradient-to-br from-[#1e2a6e] via-[#2c3cad] to-[#1a237e]" />
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_30%_40%,rgba(99,120,255,0.25)_0%,transparent_65%)]" />
        <div className="relative z-10 flex h-full flex-col px-12 py-10">
          <div className="flex items-center gap-3">
            <img
              src="/logo.png"
              alt="Nango logo"
              className="h-10 w-10 rounded-full ring-2 ring-white/20"
            />
            <span className="text-xl font-bold tracking-wide text-white">Nango</span>
          </div>
          <div className="flex flex-1 items-center justify-center py-8">
            <img
              src="/background.png"
              alt="Nango workspace visual"
              className="h-auto w-full max-w-2xl object-contain"
            />
          </div>
          <div className="pb-4">
            <p className="text-2xl font-bold leading-snug text-white">
              Turn ideas into reality, together.
            </p>
            <p className="mt-3 text-sm leading-relaxed text-white/60">
              Nango — your personal &amp; small-team AI engineering workbench.
            </p>
          </div>
        </div>
      </div>

      <div className="hidden w-px flex-shrink-0 bg-white/10 xl:block" />

      {/* Right unlock / setup / force password change form */}
      <div className="flex flex-1 items-center justify-center px-8">
        <div className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-3 xl:hidden">
            <img
              src="/logo.png"
              alt="Nango logo"
              className="h-9 w-9 rounded-full ring-2 ring-white/20"
            />
            <span className="text-xl font-bold tracking-tight text-white">Nango</span>
          </div>

          <div className="mb-6 flex items-center gap-2.5">
            {mustChangePassword ? (
              <KeyRound className="h-5 w-5 text-amber-400" />
            ) : initialized ? (
              <Lock className="h-5 w-5 text-indigo-400" />
            ) : (
              <ShieldCheck className="h-5 w-5 text-indigo-400" />
            )}
            <h1 className="text-2xl font-semibold tracking-tight">
              {mustChangePassword
                ? "Change Temporary Password"
                : initialized
                  ? "Sign in to Nango"
                  : "Create Admin Account"}
            </h1>
          </div>

          {mustChangePassword && (
            <p className="mb-4 text-xs text-white/65">
              Please set a new password for <span className="text-white">{email}</span> before
              continuing.
            </p>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {!mustChangePassword && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-white/75" htmlFor="email">
                  Email<span className="ml-0.5 text-red-400">*</span>
                </label>
                <input
                  id="email"
                  type="email"
                  autoComplete="email"
                  autoFocus={!initialized || !email}
                  required
                  maxLength={120}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full rounded-lg border border-white/15 bg-white/5 px-3.5 py-2.5 text-sm text-white placeholder-white/35 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-400/25"
                />
              </div>
            )}

            {!initialized && !mustChangePassword && (
              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-white/75"
                  htmlFor="displayName"
                >
                  Name<span className="ml-0.5 text-red-400">*</span>
                </label>
                <input
                  id="displayName"
                  type="text"
                  autoComplete="name"
                  required
                  maxLength={60}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="How should Nango call you?"
                  className="w-full rounded-lg border border-white/15 bg-white/5 px-3.5 py-2.5 text-sm text-white placeholder-white/35 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-400/25"
                />
              </div>
            )}

            <div>
              <label className="mb-1.5 block text-xs font-medium text-white/75" htmlFor="password">
                {mustChangePassword ? "Temporary Password" : "Password"}
                <span className="ml-0.5 text-red-400">*</span>
              </label>
              <input
                id="password"
                type="password"
                autoComplete={
                  mustChangePassword || initialized ? "current-password" : "new-password"
                }
                autoFocus={mustChangePassword || (initialized && Boolean(email))}
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={
                  mustChangePassword
                    ? "Enter temporary password"
                    : initialized
                      ? "Enter password"
                      : "At least 6 characters"
                }
                className="w-full rounded-lg border border-white/15 bg-white/5 px-3.5 py-2.5 text-sm text-white placeholder-white/35 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-400/25"
              />
            </div>

            {mustChangePassword && (
              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-white/75"
                  htmlFor="newPassword"
                >
                  New Password<span className="ml-0.5 text-red-400">*</span>
                </label>
                <input
                  id="newPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={6}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="At least 6 characters"
                  className="w-full rounded-lg border border-white/15 bg-white/5 px-3.5 py-2.5 text-sm text-white placeholder-white/35 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-400/25"
                />
              </div>
            )}

            {(!initialized || mustChangePassword) && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-white/75" htmlFor="confirm">
                  Confirm Password<span className="ml-0.5 text-red-400">*</span>
                </label>
                <input
                  id="confirm"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={6}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full rounded-lg border border-white/15 bg-white/5 px-3.5 py-2.5 text-sm text-white placeholder-white/35 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-400/25"
                />
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
            >
              {submitting
                ? "Please wait…"
                : mustChangePassword
                  ? "Update Password"
                  : initialized
                    ? "Sign in"
                    : "Create Admin Account"}
            </button>

            {mustChangePassword && onLogout && (
              <button
                type="button"
                onClick={onLogout}
                className="w-full rounded-lg border border-white/15 px-4 py-2 text-xs font-medium text-white/75 transition hover:bg-white/5 hover:text-white"
              >
                Sign out
              </button>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
