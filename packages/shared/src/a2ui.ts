// Shared A2UI v1.0 catalog profiles, message normalization, and validation.

export const A2UI_SPEC_VERSION = "1.0" as const;
export const NANGO_A2UI_CATALOG_ID = "nango/workspace@1" as const;

export const A2UI_CANVAS_DISPLAY_COMPONENTS = [
  "Row",
  "Column",
  "List",
  "Card",
  "Tabs",
  "Divider",
  "Text",
  "Image",
  "Icon",
  "Chart",
  "PlotlyChart",
  "DataTable",
  "KpiCard",
] as const;

export const A2UI_CHAT_FORM_COMPONENTS = [
  "Row",
  "Column",
  "Card",
  "Divider",
  "Text",
  "Icon",
  "Button",
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
] as const;

export const A2UI_CANVAS_DISPLAY_SET: ReadonlySet<string> = new Set(A2UI_CANVAS_DISPLAY_COMPONENTS);
export const A2UI_CHAT_FORM_SET: ReadonlySet<string> = new Set(A2UI_CHAT_FORM_COMPONENTS);

const V08_KEYS = ["surfaceUpdate", "dataModelUpdate", "beginRendering", "userAction"] as const;
const MAX_A2UI_BYTES = 1024 * 1024;
const MAX_A2UI_COMPONENTS = 200;
const MAX_A2UI_DEPTH = 20;

const ALLOWED_OP_BODY_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  createSurface: new Set([
    "surfaceId",
    "catalogId",
    "sendDataModel",
    "components",
    "dataModel",
    "metadata",
  ]),
  updateComponents: new Set(["surfaceId", "components"]),
  updateDataModel: new Set(["surfaceId", "path", "value"]),
  deleteSurface: new Set(["surfaceId"]),
};

export interface A2uiComponentEntry {
  id: string;
  component: string;
  [key: string]: unknown;
}

export type A2uiMessage =
  | {
      version: typeof A2UI_SPEC_VERSION;
      createSurface: {
        surfaceId: string;
        catalogId: string;
        components?: A2uiComponentEntry[];
        dataModel?: Record<string, unknown>;
        sendDataModel?: boolean;
      };
    }
  | {
      version: typeof A2UI_SPEC_VERSION;
      updateComponents: {
        surfaceId: string;
        components: A2uiComponentEntry[];
      };
    }
  | {
      version: typeof A2UI_SPEC_VERSION;
      updateDataModel: {
        surfaceId: string;
        path?: string;
        value: unknown;
      };
    }
  | {
      version: typeof A2UI_SPEC_VERSION;
      deleteSurface: {
        surfaceId: string;
      };
    };

export interface A2uiRejectedOp {
  index: number;
  reason: string;
}

export interface A2uiBlockPayload {
  specVersion: typeof A2UI_SPEC_VERSION;
  surfaceId: string;
  catalogId: string;
  messages: A2uiMessage[];
  rejected?: A2uiRejectedOp[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeComponentList(comps: unknown): unknown {
  if (!Array.isArray(comps)) return comps;
  return comps.map((entry) => {
    const obj = asRecord(entry);
    if (!obj) return entry;
    const props = asRecord(obj.props);
    if (!props) return entry;
    const { props: _ignored, ...rest } = obj;
    return { ...props, ...rest };
  });
}

// Repair common LLM outer-level nesting mistakes before strict v1.0 validation.
export function normalizeA2uiMessages(
  raw: unknown,
  fallbackSurfaceId?: string,
): { messages: Record<string, unknown>[]; errors: string[] } {
  const list = Array.isArray(raw) ? raw : asRecord(raw) ? [raw] : null;
  if (!list || list.length === 0) {
    return {
      messages: [],
      errors: ["`messages` must be a non-empty array of A2UI v1.0 messages."],
    };
  }

  const messages: Record<string, unknown>[] = [];
  const errors: string[] = [];

  for (let i = 0; i < list.length; i++) {
    const obj = asRecord(list[i]);
    if (!obj) {
      errors.push(`Message #${i}: expected an object.`);
      continue;
    }

    const legacyKey = V08_KEYS.find((k) => k in obj);
    if (legacyKey) {
      errors.push(
        `Message #${i}: legacy v0.8 key '${legacyKey}' is not supported; use v1.0 keys (createSurface, updateComponents, updateDataModel, deleteSurface).`,
      );
      continue;
    }

    const normalized: Record<string, unknown> = { ...obj, version: A2UI_SPEC_VERSION };
    const outerSurfaceId =
      typeof obj.surfaceId === "string" && obj.surfaceId.trim()
        ? obj.surfaceId.trim()
        : fallbackSurfaceId;

    // Hoist misplaced outer `components` / `surfaceId` into `updateComponents` when the inner list is empty.
    if (asRecord(normalized.updateComponents)) {
      const inner = { ...(normalized.updateComponents as Record<string, unknown>) };
      if (!inner.surfaceId && outerSurfaceId) inner.surfaceId = outerSurfaceId;
      if (
        (!Array.isArray(inner.components) || inner.components.length === 0) &&
        Array.isArray(obj.components)
      ) {
        inner.components = obj.components;
      }
      if (Array.isArray(inner.components)) {
        inner.components = normalizeComponentList(inner.components);
      }
      normalized.updateComponents = inner;
      delete normalized.components;
      delete normalized.surfaceId;
    } else if (asRecord(normalized.createSurface)) {
      const inner = { ...(normalized.createSurface as Record<string, unknown>) };
      if (!inner.surfaceId && outerSurfaceId) inner.surfaceId = outerSurfaceId;
      inner.catalogId = NANGO_A2UI_CATALOG_ID;
      if (!Array.isArray(inner.components) && Array.isArray(obj.components)) {
        inner.components = obj.components;
      }
      if (Array.isArray(inner.components)) {
        inner.components = normalizeComponentList(inner.components);
      }
      normalized.createSurface = inner;
      delete normalized.components;
      delete normalized.surfaceId;
    } else if (asRecord(normalized.updateDataModel)) {
      const inner = { ...(normalized.updateDataModel as Record<string, unknown>) };
      if (!inner.surfaceId && outerSurfaceId) inner.surfaceId = outerSurfaceId;
      if ("data" in inner && !("value" in inner)) {
        inner.value = inner.data;
        delete inner.data;
      }
      normalized.updateDataModel = inner;
      delete normalized.surfaceId;
    } else if (asRecord(normalized.deleteSurface)) {
      const inner = { ...(normalized.deleteSurface as Record<string, unknown>) };
      if (!inner.surfaceId && outerSurfaceId) inner.surfaceId = outerSurfaceId;
      normalized.deleteSurface = inner;
      delete normalized.surfaceId;
    } else if (Array.isArray(obj.components) && outerSurfaceId) {
      normalized.updateComponents = { surfaceId: outerSurfaceId, components: obj.components };
      delete normalized.components;
      delete normalized.surfaceId;
    }

    messages.push(normalized);
  }

  return { messages, errors };
}

function measureDepth(node: unknown, depth = 0): number {
  if (depth > MAX_A2UI_DEPTH) return depth;
  if (Array.isArray(node)) {
    let max = depth;
    for (const item of node) {
      max = Math.max(max, measureDepth(item, depth + 1));
      if (max > MAX_A2UI_DEPTH) return max;
    }
    return max;
  }
  if (node && typeof node === "object") {
    let max = depth;
    for (const val of Object.values(node as Record<string, unknown>)) {
      max = Math.max(max, measureDepth(val, depth + 1));
      if (max > MAX_A2UI_DEPTH) return max;
    }
    return max;
  }
  return depth;
}

export function validateA2uiMessages(
  raw: unknown,
  allowedComponents: ReadonlySet<string>,
  opts?: { fallbackSurfaceId?: string; maxBytes?: number },
): { ok: true; surfaceId: string; messages: A2uiMessage[] } | { ok: false; errors: string[] } {
  const maxBytes = opts?.maxBytes ?? MAX_A2UI_BYTES;
  const serializedLen = new TextEncoder().encode(JSON.stringify(raw ?? null)).byteLength;
  if (serializedLen > maxBytes) {
    return { ok: false, errors: [`A2UI payload exceeds ${maxBytes} byte limit.`] };
  }

  const { messages: normList, errors } = normalizeA2uiMessages(raw, opts?.fallbackSurfaceId);
  if (errors.length > 0) return { ok: false, errors };

  let surfaceId: string | null = null;
  let componentCount = 0;
  const validated: A2uiMessage[] = [];

  for (let i = 0; i < normList.length; i++) {
    const msg = normList[i]!;
    if (measureDepth(msg) > MAX_A2UI_DEPTH) {
      errors.push(`Message #${i}: exceeds max nesting depth (${MAX_A2UI_DEPTH}).`);
      continue;
    }

    const opKeys = (
      ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"] as const
    ).filter((k) => asRecord(msg[k]) !== null);
    if (opKeys.length !== 1) {
      errors.push(
        `Message #${i}: must contain exactly one of createSurface, updateComponents, updateDataModel, deleteSurface.`,
      );
      continue;
    }
    const opKey = opKeys[0]!;
    const extraTopKeys = Object.keys(msg).filter((k) => k !== "version" && k !== opKey);
    if (extraTopKeys.length > 0) {
      errors.push(
        `Message #${i}: unrecognized top-level key(s): ${extraTopKeys.join(", ")} (only 'version' and '${opKey}' are allowed).`,
      );
      continue;
    }

    const body = msg[opKey] as Record<string, unknown>;
    const allowedBodyKeys = ALLOWED_OP_BODY_KEYS[opKey];
    if (allowedBodyKeys) {
      const extraBodyKeys = Object.keys(body).filter((k) => !allowedBodyKeys.has(k));
      if (extraBodyKeys.length > 0) {
        errors.push(
          `Message #${i} (${opKey}): unrecognized key(s): ${extraBodyKeys.join(", ")} (allowed: ${[...allowedBodyKeys].join(", ")}).`,
        );
        continue;
      }
    }

    const sid = typeof body.surfaceId === "string" ? body.surfaceId.trim() : "";
    if (!sid) {
      errors.push(`Message #${i} (${opKey}): missing non-empty surfaceId.`);
      continue;
    }
    if (surfaceId === null) surfaceId = sid;
    else if (surfaceId !== sid) {
      errors.push(
        `Message #${i} (${opKey}): mismatched surfaceId '${sid}' (expected '${surfaceId}').`,
      );
      continue;
    }

    if (opKey === "createSurface" || opKey === "updateComponents") {
      const comps = body.components;
      if (opKey === "updateComponents" && (!Array.isArray(comps) || comps.length === 0)) {
        errors.push(`Message #${i} (updateComponents): requires a non-empty components array.`);
        continue;
      }
      if (Array.isArray(comps)) {
        componentCount += comps.length;
        if (componentCount > MAX_A2UI_COMPONENTS) {
          errors.push(`Surface exceeds max component count (${MAX_A2UI_COMPONENTS}).`);
          continue;
        }
        for (let cIdx = 0; cIdx < comps.length; cIdx++) {
          const comp = asRecord(comps[cIdx]);
          const cid = typeof comp?.id === "string" ? comp.id.trim() : "";
          const cname = typeof comp?.component === "string" ? comp.component.trim() : "";
          if (!cid || !cname) {
            errors.push(`Message #${i} component #${cIdx}: missing string 'id' or 'component'.`);
            continue;
          }
          if (!allowedComponents.has(cname)) {
            errors.push(
              `Message #${i} component '${cid}': component '${cname}' is not in the allowed catalog.`,
            );
          }
        }
      }
    }

    validated.push(msg as unknown as A2uiMessage);
  }

  if (errors.length > 0 || !surfaceId) {
    return { ok: false, errors: errors.length > 0 ? errors : ["No valid A2UI messages found."] };
  }
  return { ok: true, surfaceId, messages: validated };
}

export function mergeA2uiMessages(
  existing: readonly A2uiMessage[],
  incoming: readonly A2uiMessage[],
): A2uiMessage[] {
  let next = [...existing];
  for (const msg of incoming) {
    if ("deleteSurface" in msg) {
      next = [];
    } else if ("createSurface" in msg) {
      next = [msg];
    } else {
      next.push(msg);
    }
  }
  return next;
}
