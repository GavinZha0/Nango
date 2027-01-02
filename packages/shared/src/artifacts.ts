// File-first snapshot Artifact contracts (shared by daemon, SQLite index, and UI).
import type { CanvasBlock, CanvasBlockKind, CanvasItemProvenance } from "./canvas.js";

export type ArtifactKind = CanvasBlockKind | "report";

export interface ArtifactVersionMeta {
  version: number;
  createdAt: string;
  createdBy: string;
  sourceRevision?: number;
  provenance: CanvasItemProvenance;
  sizeBytes: number;
  contentHash: string;
}

export interface ArtifactManifest {
  id: string;
  folder: string;
  slug: string;
  title: string;
  kind: ArtifactKind;
  blockKinds: CanvasBlockKind[];
  latestVersion: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  sourceSessionId?: string;
  sourceItemId?: string;
  versions: ArtifactVersionMeta[];
}

export interface ArtifactSummaryDto {
  id: string;
  folder: string;
  slug: string;
  title: string;
  kind: ArtifactKind;
  latestVersion: number;
  createdBy: string;
  updatedAt: string;
  sourceSessionId: string | null;
  sourceItemId: string | null;
  sourceRevision: number | null;
  contentHash: string;
}

export interface ArtifactSnapshot {
  version: number;
  title: string;
  blocks: CanvasBlock[];
  createdAt: string;
  createdBy: string;
  provenance: CanvasItemProvenance;
}

export interface ArtifactDetailDto {
  manifest: ArtifactManifest;
  snapshot: ArtifactSnapshot;
}

export interface SavedCanvasArtifactRef {
  artifactId: string;
  version: number;
  sourceRevision: number;
}

export interface SaveArtifactRequest {
  sessionId: string;
  itemId: string;
  revision: number;
  folder?: string;
  title?: string;
}

export interface SaveArtifactResponse {
  artifact: ArtifactSummaryDto;
  version: number;
  created: boolean;
}

export const ARTIFACT_SHARE_TTL_OPTIONS = [
  { label: "1 hour", seconds: 3_600 },
  { label: "24 hours", seconds: 86_400 },
  { label: "7 days", seconds: 604_800 },
  { label: "30 days", seconds: 2_592_000 },
] as const;

export type ArtifactShareTtlSec = (typeof ARTIFACT_SHARE_TTL_OPTIONS)[number]["seconds"];

export const DEFAULT_ARTIFACT_SHARE_TTL_SEC: ArtifactShareTtlSec = 604_800;

const ALLOWED_SHARE_TTLS = new Set<number>(ARTIFACT_SHARE_TTL_OPTIONS.map((o) => o.seconds));

export function isAllowedArtifactShareTtl(value: unknown): value is ArtifactShareTtlSec {
  return typeof value === "number" && ALLOWED_SHARE_TTLS.has(value);
}

export interface ArtifactShareDto {
  id: string;
  artifactId: string;
  version: number;
  tokenPrefix: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  viewCount: number;
  lastViewedAt: string | null;
}

export interface CreateArtifactShareRequest {
  version: number;
  ttlSec: ArtifactShareTtlSec;
}

export interface CreateArtifactShareResponse {
  share: ArtifactShareDto;
  token: string;
  path: string;
  url: string;
}

export interface ListArtifactSharesResponse {
  enabled: boolean;
  items: ArtifactShareDto[];
}

export interface SharedArtifactDto {
  title: string;
  version: number;
  createdAt: string;
  expiresAt: string;
  blocks: CanvasBlock[];
}
