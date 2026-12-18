/**
 * AG-UI entity projection — server-only. See docs/backend-integration.md.
 */

import "server-only";

import type {
  EntityDescriptor,
  EntityFetchOptions,
  EntityFetchResult,
} from "../types";

const DEFAULT_AGUI_AGENT_ID = "default";

/**
 * Resolve `{agentId}` template in an AG-UI endpoint URL.
 * When `agentId` is omitted or the URL has no `{agentId}`, returns the
 * normalized base URL as-is (single-agent fallback).
 */
export function resolveAguiEndpointUrl(
  templateUrl: string,
  agentId?: string,
): string {
  const cleanUrl = templateUrl.replace(/\/+$/, "");
  if (!agentId || !cleanUrl.includes("{agentId}")) {
    return cleanUrl;
  }
  // SECURITY: encode interpolated agentId to prevent path traversal or query injection.
  return cleanUrl.replaceAll("{agentId}", encodeURIComponent(agentId));
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * AG-UI is a pure execution protocol with no universal discovery endpoint.
 * Project descriptors statically from the credential's URL template and
 * optional `metadata.agentIds` / `metadata.description`.
 */
export async function fetchAguiEntitiesServer(
  credentialId: string,
  restUrl: string,
  _token: string,
  options?: EntityFetchOptions,
): Promise<EntityFetchResult> {
  const configuredIds = (options?.metadata?.agentIds ?? [])
    .map((id) => id.trim())
    .filter(Boolean);
  const description = options?.metadata?.description?.trim() || undefined;

  if (configuredIds.length === 0 && restUrl.includes("{agentId}")) {
    return {
      entities: [],
      errors: [
        {
          source: restUrl,
          message:
            "Endpoint URL contains {agentId} placeholder but no Agent IDs are configured.",
        },
      ],
    };
  }

  const probeUrl = resolveAguiEndpointUrl(
    restUrl,
    configuredIds[0] ?? DEFAULT_AGUI_AGENT_ID,
  );
  if (!isValidHttpUrl(probeUrl)) {
    return {
      entities: [],
      errors: [{ source: restUrl, message: "Invalid AG-UI endpoint URL." }],
    };
  }

  if (configuredIds.length === 0) {
    const entity: EntityDescriptor = {
      id: DEFAULT_AGUI_AGENT_ID,
      kind: "agent",
      name: options?.credentialName?.trim() || "AG-UI Agent",
      description,
      provider: "agui",
      credentialId,
    };
    return { entities: [entity], errors: [] };
  }

  const entities: EntityDescriptor[] = configuredIds.map((agentId) => ({
    id: agentId,
    kind: "agent",
    name: agentId,
    description,
    provider: "agui",
    credentialId,
  }));
  return { entities, errors: [] };
}
