// Lightweight History API route helpers (zero router dependencies).
import type { NavSection } from "../store/workbench";

const VALID_SECTIONS: ReadonlySet<string> = new Set<NavSection>([
  "canvas",
  "tasks",
  "agents",
  "teams",
  "skills",
  "kb",
  "memory",
  "schedules",
  "ssh",
  "datasources",
  "mcp",
  "credentials",
  "users",
  "audit",
  "profile",
  "guardrails",
  "settings",
]);

export const FULLSCREEN_SECTIONS: ReadonlySet<NavSection> = new Set<NavSection>([
  "canvas",
  "credentials",
  "users",
  "audit",
  "profile",
  "guardrails",
  "settings",
  "memory",
]);

export interface ParsedRoute {
  section: NavSection;
  selectedId: string | null;
}

export function parseRoute(pathname: string): ParsedRoute {
  const clean = pathname.split("?")[0]?.split("#")[0] ?? "/";
  const parts = clean.split("/").filter(Boolean);
  const head = parts[0]?.toLowerCase() ?? "";
  if (!head || !VALID_SECTIONS.has(head)) {
    return { section: "tasks", selectedId: null };
  }
  const section = head as NavSection;
  const rawId = parts[1];
  const selectedId = rawId && !FULLSCREEN_SECTIONS.has(section) ? decodeURIComponent(rawId) : null;
  return { section, selectedId };
}

export function formatRoute(section: NavSection, selectedId: string | null): string {
  if (section === "tasks" && !selectedId) return "/";
  if (selectedId && !FULLSCREEN_SECTIONS.has(section)) {
    return `/${section}/${encodeURIComponent(selectedId)}`;
  }
  return `/${section}`;
}

export function pushRoute(path: string): void {
  if (typeof window === "undefined") return;
  if (window.location.pathname + window.location.search === path) return;
  window.history.pushState(null, "", path);
}
