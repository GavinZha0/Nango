/**
 * AG-UI provider — single-entry registration. See docs/backend-integration.md.
 */

import "server-only";

import type { BackendModule } from "../types";
import { aguiAdapter } from "./adapter";
import { aguiChatHandler } from "./chat.server";
import { fetchAguiEntitiesServer } from "./entity.server";

export const aguiBackend: BackendModule = {
  id: "agui",
  capabilities: aguiAdapter.capabilities,
  controlPlane: {
    adapter: aguiAdapter,
    fetchEntities: fetchAguiEntitiesServer,
  },
  dataPlane: {
    chatHandler: aguiChatHandler,
  },
};
