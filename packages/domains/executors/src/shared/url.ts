// URL template resolution helpers for external agent endpoints.
import { NangoError } from "@nango/shared";

export function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function resolveTemplateUrl(urlTemplate: string, agentId: string): string {
  const clean = urlTemplate.trim();
  if (!clean) {
    throw new NangoError("INVALID_STATE", "External endpoint urlTemplate is empty");
  }
  if (!clean.includes("{agentId}")) {
    return stripTrailingSlash(clean);
  }
  const encoded = encodeURIComponent(agentId);
  return stripTrailingSlash(clean.replaceAll("{agentId}", encoded));
}
