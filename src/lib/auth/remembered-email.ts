/**
 * Non-sensitive remembered-email cookie helper for the sign-in form.
 *
 * Uses a host-scoped cookie (rather than `localStorage`) so the last signed-in
 * email survives dynamic loopback port changes in Nango Desktop (`127.0.0.1`).
 * Never stores passwords or session secrets.
 */

export const REMEMBERED_EMAIL_COOKIE = "nango_last_email";
export const REMEMBERED_EMAIL_MAX_AGE_S = 60 * 60 * 24 * 365;

const MAX_EMAIL_LENGTH = 254;

/**
 * Normalize and validate a candidate email string read from or written to the
 * remembered-email cookie. Returns `""` for empty or malformed values.
 */
export function sanitizeRememberedEmail(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return "";
  }
  const trimmed = decoded.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_LENGTH) return "";
  if (/[\r\n\0;,\s]/.test(trimmed)) return "";
  if (!trimmed.includes("@")) return "";
  return trimmed;
}

/**
 * Persist the last successfully signed-in/signed-up email in a host-scoped cookie.
 */
export function persistRememberedEmail(email: string): void {
  if (typeof document === "undefined") return;
  const safe = sanitizeRememberedEmail(email);
  if (!safe) return;
  const secure =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "; Secure"
      : "";
  document.cookie = `${REMEMBERED_EMAIL_COOKIE}=${encodeURIComponent(safe)}; Path=/; Max-Age=${REMEMBERED_EMAIL_MAX_AGE_S}; SameSite=Lax${secure}`;
}

/**
 * Remove the remembered-email cookie (e.g. when switching accounts).
 */
export function clearRememberedEmail(): void {
  if (typeof document === "undefined") return;
  const secure =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "; Secure"
      : "";
  document.cookie = `${REMEMBERED_EMAIL_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
}
