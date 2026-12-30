// Shared form slug/ID generation and required-field highlight helpers.
import { useCallback, useState } from "react";

export const MISSING_FIELD_CLASS = "border-destructive ring-1 ring-destructive/40";

export function slugifyId(name: string, maxLen = 48): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}

export function generateUniqueId(
  name: string,
  prefix: string,
  existingIds: ReadonlySet<string>,
  maxLen = 48,
): string {
  const slug = slugifyId(name, maxLen);
  const base =
    slug && /^[a-z0-9]/.test(slug) ? slug : `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

export function fieldInputClass(
  baseClass: string,
  isMissing: boolean,
  normalBorderClass = "border-input focus:border-indigo-400",
): string {
  return `${baseClass} ${isMissing ? MISSING_FIELD_CLASS : normalBorderClass}`;
}

export function useRequiredFields<K extends string = string>() {
  const [missingFields, setMissingFields] = useState<Set<K>>(() => new Set());

  const clearMissing = useCallback((field: K) => {
    setMissingFields((prev) => {
      if (!prev.has(field)) return prev;
      const next = new Set(prev);
      next.delete(field);
      return next;
    });
  }, []);

  const resetMissing = useCallback(() => {
    setMissingFields(new Set());
  }, []);

  return { missingFields, setMissingFields, clearMissing, resetMissing };
}
