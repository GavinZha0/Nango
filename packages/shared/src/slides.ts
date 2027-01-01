// Shared Slides deck contracts and pure incremental edit reducer (ported from V1).

export interface SlideColumn {
  title?: string;
  body?: string;
  bullets?: string[];
}

export interface SlideMetric {
  label: string;
  value: string;
  delta?: string;
}

export interface SlideItem {
  id: string;
  title?: string;
  subtitle?: string;
  layout?: "title" | "content" | "two-column" | "metrics" | "code";
  body?: string;
  bullets?: string[];
  columns?: SlideColumn[];
  metrics?: SlideMetric[];
  code?: { language?: string; code: string };
  notes?: string;
}

export interface SlidesDeckDoc {
  title?: string;
  subtitle?: string;
  slides: SlideItem[];
}

export interface SlidesBlockPayload {
  doc: SlidesDeckDoc;
}

export type SlideEditAction = "delete" | "replace" | "insert";

export interface SlideEditOperation {
  action: SlideEditAction;
  targetSlideIds?: string[];
  slides?: SlideItem[];
}

export interface SlideEditResult {
  doc: SlidesDeckDoc;
  changed: boolean;
}

// CONTRACT: Pure reducer preserving slide-ID immutability on replace and retaining >= 1 slide on delete.
export function applySlideEdit(
  baseDoc: SlidesDeckDoc,
  operation: SlideEditOperation,
): SlideEditResult {
  const existing = Array.isArray(baseDoc.slides) ? baseDoc.slides : [];
  const targetIds = operation.targetSlideIds ?? [];
  const incoming = Array.isArray(operation.slides) ? operation.slides : [];

  if (operation.action === "delete") {
    if (targetIds.length === 0) return { doc: baseDoc, changed: false };
    const toDelete = new Set(targetIds.map(String));
    const remaining = existing.filter((s) => !toDelete.has(String(s.id)));
    if (remaining.length === existing.length || remaining.length === 0) {
      return { doc: baseDoc, changed: false };
    }
    return { doc: { ...baseDoc, slides: remaining }, changed: true };
  }

  if (operation.action === "replace") {
    if (targetIds.length === 0 || incoming.length === 0) {
      return { doc: baseDoc, changed: false };
    }
    const replaceMap = new Map<string, SlideItem>();
    for (let i = 0; i < targetIds.length; i++) {
      const targetId = String(targetIds[i]);
      const replacement = incoming[i];
      if (replacement) {
        replaceMap.set(targetId, { ...replacement, id: targetId });
      }
    }
    let matched = 0;
    const updated = existing.map((s) => {
      const rep = replaceMap.get(String(s.id));
      if (!rep) return s;
      matched++;
      return rep;
    });
    if (matched === 0) return { doc: baseDoc, changed: false };
    return { doc: { ...baseDoc, slides: updated }, changed: true };
  }

  if (operation.action === "insert") {
    if (incoming.length === 0) return { doc: baseDoc, changed: false };
    let insertIdx = existing.length;
    if (targetIds.length > 0 && targetIds[0] !== undefined) {
      const anchor = String(targetIds[0]);
      if (anchor === "0") {
        insertIdx = 0;
      } else {
        const found = existing.findIndex((s) => String(s.id) === anchor);
        if (found !== -1) insertIdx = found + 1;
      }
    }
    const updated = [...existing.slice(0, insertIdx), ...incoming, ...existing.slice(insertIdx)];
    return { doc: { ...baseDoc, slides: updated }, changed: true };
  }

  return { doc: baseDoc, changed: false };
}
