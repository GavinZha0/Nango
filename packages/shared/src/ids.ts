// Monotonic time-ordered id (ms hex + 6 random bytes). Web-crypto safe for browser & Node.
export function createId(prefix?: string): string {
  const ts = Date.now().toString(16).padStart(11, "0");
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let rand = "";
  for (const b of bytes) rand += b.toString(16).padStart(2, "0");
  return prefix ? `${prefix}_${ts}${rand}` : `${ts}${rand}`;
}

export function slugifyId(raw: string, maxLen = 63): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}
