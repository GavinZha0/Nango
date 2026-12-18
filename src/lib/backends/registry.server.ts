/**
 * Backend provider registry — server-only. See docs/backend-integration.md.
 */

import "server-only";

import type {
  IBackendChatHandler,
  BackendId,
  BackendModule,
} from "./types";
import { isSupportedBackend } from "./types";
import { agnoBackend } from "./agno/index.server";
import { difyBackend } from "./dify/index.server";
import { mastraBackend } from "./mastra/index.server";
import { a2aBackend } from "./a2a/index.server";
import { aguiBackend } from "./agui/index.server";

export const BACKENDS = {
  agno: agnoBackend,
  mastra: mastraBackend,
  dify: difyBackend,
  a2a: a2aBackend,
  agui: aguiBackend,
} as const satisfies Record<BackendId, BackendModule>;

export function getBackend(id: BackendId): BackendModule {
  return BACKENDS[id];
}

/** CONTRACT: returns null on unknown / untrusted input. */
export function getChatHandler(
  provider: string | null | undefined,
): IBackendChatHandler | null {
  return isSupportedBackend(provider)
    ? BACKENDS[provider].dataPlane.chatHandler
    : null;
}
