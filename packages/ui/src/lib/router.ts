// Lightweight History API route helpers (zero router dependencies).
import type { NavSection } from "../store/workbench";

const VALID_SECTIONS: ReadonlySet<string> = new Set<NavSection>([
  "canvas",
  "artifacts",
  "codeflows",
  "tasks",
  "agents",
  "teams",
  "skills",
  "kb",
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
  "artifacts",
  "codeflows",
  "credentials",
  "users",
  "audit",
  "profile",
  "guardrails",
  "settings",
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
  const selectedId =
    section === "codeflows"
      ? parts.length >= 3
        ? `${decodeURIComponent(parts[1]!)}/${decodeURIComponent(parts[2]!)}`
        : rawId
          ? decodeURIComponent(rawId)
          : null
      : rawId && (section === "artifacts" || !FULLSCREEN_SECTIONS.has(section))
        ? decodeURIComponent(rawId)
        : null;
  return { section, selectedId };
}

export function formatRoute(section: NavSection, selectedId: string | null): string {
  if (section === "tasks" && !selectedId) return "/";
  if (selectedId && section === "codeflows") {
    const [g, s] = selectedId.split("/", 2);
    if (g && s) return `/codeflows/${encodeURIComponent(g)}/${encodeURIComponent(s)}`;
    return `/codeflows/${encodeURIComponent(selectedId)}`;
  }
  if (selectedId && (section === "artifacts" || !FULLSCREEN_SECTIONS.has(section))) {
    return `/${section}/${encodeURIComponent(selectedId)}`;
  }
  return `/${section}`;
}

export function pushRoute(path: string): void {
  if (typeof window === "undefined") return;
  if (window.location.pathname + window.location.search === path) return;
  window.history.pushState(null, "", path);
}
