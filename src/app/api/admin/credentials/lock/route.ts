import "server-only";

import { NextResponse } from "next/server";

import { NO_STORE_HEADERS, revokeRevealWindow } from "@/lib/credentials/reveal-session";
import { withAdmin } from "@/lib/http/route-handlers";

const ROUTE = "/api/admin/credentials/lock";

export const POST = withAdmin(ROUTE, async ({ session, log }) => {
  revokeRevealWindow(session.session.id);
  log.info({ event: "credential_reveal_locked", userId: session.user.id }, "credential reveal locked");
  return new NextResponse(null, { status: 204, headers: NO_STORE_HEADERS });
});
