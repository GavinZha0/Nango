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
