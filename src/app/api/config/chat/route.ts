/**
 * GET /api/config/chat — session-scoped read of chat composer attachment limits.
 */

import "server-only";

import { NextResponse } from "next/server";

import { withSession } from "@/lib/http/route-handlers";
import { getChatAttachmentLimits } from "@/lib/chat/attachments.server";

const ROUTE = "/api/config/chat";

export const GET = withSession(ROUTE, async () => {
  return NextResponse.json(getChatAttachmentLimits());
});
