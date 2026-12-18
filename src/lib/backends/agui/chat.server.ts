/**
 * AG-UI chat handler — direct passthrough via `@ag-ui/client` `HttpAgent`.
 * See docs/backend-integration.md.
 */

import "server-only";

import { HttpAgent } from "@/lib/copilot/index.server";
import type { ChatContext, IBackendChatHandler } from "../types";
import {
  buildAuthHeaders,
  resolveBridgeCredential,
} from "../bridge-runtime-kit.server";
import { resolveAguiEndpointUrl } from "./entity.server";

export const aguiChatHandler: IBackendChatHandler = {
  provider: "agui",

  async buildAgent(ctx: ChatContext) {
    const resolved = await resolveBridgeCredential(ctx.credentialId, {
      errorMessages: {
        missingRestUrl: "AG-UI endpoint URL is not configured on this credential.",
      },
    });
    if (!resolved.ok) return resolved.response;

    const { baseUrl, apiKey, credential } = resolved.value;
    const url = resolveAguiEndpointUrl(baseUrl, ctx.agentId);

    return new HttpAgent({
      url,
      agentId: ctx.agentId,
      headers: buildAuthHeaders(apiKey, credential.type, credential.headerName),
    });
  },
};
