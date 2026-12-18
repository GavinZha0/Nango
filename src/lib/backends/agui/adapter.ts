/**
 * AG-UI backend metadata adapter — client-safe. See docs/backend-integration.md.
 */

import type { BackendCapabilities, IBackendAdapter } from "../types";

const capabilities: BackendCapabilities = {
  displayName: "AG-UI",
  entityKinds: ["agent"],
  trimMessages: false,
};

export const aguiAdapter: IBackendAdapter = {
  provider: "agui",
  capabilities,
};
