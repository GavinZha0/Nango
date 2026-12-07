/**
 * Isomorphic helpers for folding `generative-ui-surface` activity
 * snapshots/deltas and validating `GenerativeUISurfaceContent` documents.
 *
 * Kept free of React imports so both server-side replay rebuilders and
 * client-side live subscribers share the exact same folding semantics.
 */

import { GenerativeUISurfaceContentSchema } from "@copilotkit/core/generative-ui";
import {
  createGenerativeUI,
  STANDARD_CATALOG_ID,
  standardDeclarations,
  type GenerativeUISurfaceContent,
} from "@copilotkit/shared/generative-ui";

const HEADLESS_COMPONENTS = Object.fromEntries(
  Object.entries(standardDeclarations).map(([name, decl]) => [
    name,
    { ...decl, component: null },
  ]),
) as unknown as Parameters<typeof createGenerativeUI>[0]["components"];

/**
 * Build a framework-agnostic GenerativeUI catalog matching `catalogId`
 * (e.g. `"nango/workspace@1"` or `"copilotkit/standard@1"`) without pulling
 * `@copilotkit/react-core/v2/generative-ui` React component bundles.
 */
export function createHeadlessCatalog(catalogId: string) {
  return createGenerativeUI({
    id: catalogId || STANDARD_CATALOG_ID,
    components: HEADLESS_COMPONENTS,
  });
}

export interface SurfacePatchOp {
  op: string;
  path: string;
  value?: unknown;
}

/**
 * Apply CopilotKit `generative-ui-surface` JSON-Patch deltas immutably.
 * Supports the four paths emitted by the runtime:
 *   - `/operations/-` (append operation) and `/operations/<idx>`
 *   - `/status`
 *   - `/rejected`
 *   - `/rejected/-` (append rejection)
 */
export function applySurfaceDelta(
  current: Record<string, unknown>,
  patch: ReadonlyArray<SurfacePatchOp>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  let opsCloned = false;
  let rejectedCloned = false;

  const ensureOps = (): unknown[] => {
    if (!opsCloned) {
      next.operations = Array.isArray(next.operations) ? [...next.operations] : [];
      opsCloned = true;
    }
    return next.operations as unknown[];
  };

  const ensureRejected = (): unknown[] => {
    if (!rejectedCloned) {
      next.rejected = Array.isArray(next.rejected) ? [...next.rejected] : [];
      rejectedCloned = true;
    }
    return next.rejected as unknown[];
  };

  for (const step of patch) {
    if (!step || typeof step.path !== "string") continue;

    if (step.path === "/operations/-") {
      if (step.op === "add" || step.op === "replace") {
        ensureOps().push(step.value);
      }
      continue;
    }

    if (step.path.startsWith("/operations/")) {
      const idxStr = step.path.slice("/operations/".length);
      const idx = Number(idxStr);
      if (Number.isInteger(idx) && idx >= 0 && (step.op === "replace" || step.op === "add")) {
        const ops = ensureOps();
        ops[idx] = step.value;
      }
      continue;
    }

    if (step.path === "/status") {
      if (step.op === "replace" || step.op === "add") {
        next.status = step.value;
      }
      continue;
    }

    if (step.path === "/rejected") {
      if (step.op === "replace" || step.op === "add") {
        next.rejected = Array.isArray(step.value) ? [...step.value] : [];
        rejectedCloned = true;
      }
      continue;
    }

    if (step.path === "/rejected/-") {
      if (step.op === "add" || step.op === "replace") {
        ensureRejected().push(step.value);
      }
      continue;
    }
  }

  return next;
}

/** Validate and return a `GenerativeUISurfaceContent` document, or `null` if invalid. */
export function parseSurfaceContent(raw: unknown): GenerativeUISurfaceContent | null {
  const res = GenerativeUISurfaceContentSchema.safeParse(raw);
  return res.success ? (res.data as GenerativeUISurfaceContent) : null;
}

/** Deterministic outcomeId for an A2UI surface within a thread. */
export function deriveSurfaceOutcomeId(surfaceId: string): string {
  return `genui:${surfaceId}`;
}

export interface SurfaceInspection {
  /** True when the active component tree currently contains a `Form` node. */
  hasForm: boolean;
  /** True when the active tree has agent-bound actions (`Form`, `FollowUp`, or `{ event }` bindings). */
  hasAgentActions: boolean;
}

function collectChildRefsFromNode(node: Record<string, unknown>): string[] {
  const refs: string[] = [];
  if (typeof node.child === "string") refs.push(node.child);
  if (typeof node.trigger === "string") refs.push(node.trigger);
  if (typeof node.content === "string") refs.push(node.content);
  if (typeof node.header === "string") refs.push(node.header);
  if (typeof node.footer === "string") refs.push(node.footer);

  if (Array.isArray(node.children)) {
    for (const item of node.children) {
      if (typeof item === "string") refs.push(item);
    }
  } else if (isPlainObject(node.children) && typeof node.children.componentId === "string") {
    refs.push(node.children.componentId);
  }

  if (Array.isArray(node.tabs)) {
    for (const tab of node.tabs) {
      if (isPlainObject(tab) && typeof tab.child === "string") refs.push(tab.child);
    }
  }

  if (Array.isArray(node.columns)) {
    for (const col of node.columns) {
      if (isPlainObject(col) && typeof col.componentId === "string") refs.push(col.componentId);
    }
  }

  return refs;
}

function containsAgentEventBinding(value: unknown, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => containsAgentEventBinding(item, depth + 1));
  }
  const rec = value as Record<string, unknown>;
  if (isPlainObject(rec.event) && typeof rec.event.name === "string" && rec.event.name.length > 0) {
    return true;
  }
  for (const val of Object.values(rec)) {
    if (containsAgentEventBinding(val, depth + 1)) return true;
  }
  return false;
}

/**
 * Inspect the effective (post-delta) reachable component tree of a surface.
 * Replays `createSurface` / `updateComponents` / `deleteSurface` in order so
 * a surface that started as a `Form` and later updated into a report no longer
 * reports `hasForm: true`.
 */
export function inspectSurface(surface: GenerativeUISurfaceContent): SurfaceInspection {
  const nodes = new Map<string, Record<string, unknown>>();
  for (const op of surface.operations) {
    if (!op || typeof op !== "object") continue;
    const rec = op as unknown as Record<string, unknown>;
    if (isPlainObject(rec.deleteSurface)) {
      nodes.clear();
      continue;
    }
    const sources = [
      isPlainObject(rec.createSurface) ? rec.createSurface.components : undefined,
      isPlainObject(rec.updateComponents) ? rec.updateComponents.components : undefined,
    ];
    for (const components of sources) {
      if (!Array.isArray(components)) continue;
      for (const comp of components) {
        if (!isPlainObject(comp) || typeof comp.id !== "string") continue;
        nodes.set(comp.id, comp);
      }
    }
  }

  if (nodes.size === 0) {
    return { hasForm: false, hasAgentActions: false };
  }

  // Walk reachable nodes from `root` when present so orphaned nodes left behind
  // after an in-place `updateComponents` replacement do not skew inspection.
  const activeNodes: Record<string, unknown>[] = [];
  if (nodes.has("root")) {
    const visited = new Set<string>();
    const queue = ["root"];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const node = nodes.get(id);
      if (!node) continue;
      activeNodes.push(node);
      for (const childId of collectChildRefsFromNode(node)) {
        if (!visited.has(childId)) queue.push(childId);
      }
    }
  } else {
    activeNodes.push(...nodes.values());
  }

  let hasForm = false;
  let hasAgentActions = false;
  for (const node of activeNodes) {
    if (node.component === "Form") {
      hasForm = true;
      hasAgentActions = true;
      break;
    }
    if (node.component === "FollowUp" || containsAgentEventBinding(node)) {
      hasAgentActions = true;
    }
  }

  return { hasForm, hasAgentActions };
}

/** True when the active surface is an interactive form panel (not saveable as an Artifact). */
export function isInteractiveFormSurface(surface: GenerativeUISurfaceContent): boolean {
  return inspectSurface(surface).hasForm;
}

/** True when the active surface contains agent-bound interactive actions (`Form`, `FollowUp`, or `{ event }`). */
export function surfaceHasAgentActions(surface: GenerativeUISurfaceContent): boolean {
  return inspectSurface(surface).hasAgentActions;
}

/**
 * Best-effort human-readable title for an A2UI surface: inspects `createSurface`
 * and `updateComponents` operations for the first literal `Title` component's
 * `text` (falling back to the first literal `Text` component, then `surfaceId`).
 */
export function extractSurfaceTitle(surface: GenerativeUISurfaceContent): string {
  let firstText: string | null = null;
  for (const op of surface.operations) {
    if (!op || typeof op !== "object") continue;
    const rec = op as unknown as Record<string, unknown>;
    const sources = [
      (rec.createSurface as { components?: unknown[] } | undefined)?.components,
      (rec.updateComponents as { components?: unknown[] } | undefined)?.components,
    ];
    for (const components of sources) {
      if (!Array.isArray(components)) continue;
      for (const comp of components) {
        if (!comp || typeof comp !== "object") continue;
        const c = comp as Record<string, unknown>;
        if (c.component === "Title" && typeof c.text === "string" && c.text.trim().length > 0) {
          return c.text.trim();
        }
        if (
          firstText === null &&
          c.component === "Text" &&
          typeof c.text === "string" &&
          c.text.trim().length > 0
        ) {
          const trimmed = c.text.trim();
          firstText = trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
        }
      }
    }
  }
  return firstText ?? surface.surfaceId;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function normalizeRenderUiOperation(op: unknown): { op: unknown; changed: boolean } {
  if (!isPlainObject(op)) return { op, changed: false };
  const next: Record<string, unknown> = { ...op };
  let changed = false;

  if (isPlainObject(next.updateComponents)) {
    const uc = { ...next.updateComponents };
    if (
      (!Array.isArray(uc.components) || uc.components.length === 0) &&
      Array.isArray(next.components) &&
      next.components.length > 0
    ) {
      uc.components = next.components;
      delete next.components;
      changed = true;
    }
    if (!uc.surfaceId && typeof next.surfaceId === "string") {
      uc.surfaceId = next.surfaceId;
      changed = true;
    }
    if ("surfaceId" in next) {
      delete next.surfaceId;
      changed = true;
    }
    if (changed) next.updateComponents = uc;
  } else if (isPlainObject(next.createSurface)) {
    const cs = { ...next.createSurface };
    for (const key of ["surfaceId", "catalogId", "dataModel", "components"] as const) {
      if (key in next) {
        if (
          cs[key] === undefined ||
          (key === "components" && Array.isArray(cs.components) && cs.components.length === 0)
        ) {
          cs[key] = next[key];
        }
        delete next[key];
        changed = true;
      }
    }
    if (changed) next.createSurface = cs;
  } else if (isPlainObject(next.updateDataModel)) {
    const ud = { ...next.updateDataModel };
    for (const key of ["surfaceId", "path", "value"] as const) {
      if (key in next) {
        if (ud[key] === undefined) ud[key] = next[key];
        delete next[key];
        changed = true;
      }
    }
    if (changed) next.updateDataModel = ud;
  }

  return { op: changed ? next : op, changed };
}

/**
 * Repair common LLM argument nesting mistakes on `render_ui` (e.g. placing
 * `components` / `surfaceId` at the outer operation object alongside an empty
 * `updateComponents: { components: [] }`) before CopilotKit's
 * `GenerativeUIMiddleware` validates them. Returns `rawJson` untouched if
 * nothing needed repair or if `rawJson` is not valid JSON.
 */
export function normalizeRenderUiArgsJson(rawJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return rawJson;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.operations)) {
    return rawJson;
  }

  let anyChanged = false;
  const operations = parsed.operations.map((item) => {
    const res = normalizeRenderUiOperation(item);
    if (res.changed) anyChanged = true;
    return res.op;
  });

  if (!anyChanged) return rawJson;
  return JSON.stringify({ ...parsed, operations });
}
