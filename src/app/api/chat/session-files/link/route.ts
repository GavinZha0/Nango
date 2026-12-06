import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { getChatAttachmentLimits } from "@/lib/chat/attachments.server";
import {
  linkDesktopSessionFile,
  toSessionFileDto,
} from "@/lib/chat/session-files.server";
import { withSession } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";

const ROUTE = "/api/chat/session-files/link";

const linkSchema = z.object({
  path: z.string().min(1),
  mimeType: z.string().optional(),
});

/**
 * POST /api/chat/session-files/link
 *
 * Desktop-only zero-copy attachment linking: validates a local host file path
 * resolved via Electron `webUtils.getPathForFile` and grants temporary read-only
 * access scoped to the authenticated user.
 */
export const POST = withSession(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, linkSchema);
  const limits = getChatAttachmentLimits();
  const grant = await linkDesktopSessionFile({
    userId: session.user.id,
    rawPath: body.path,
    mimeType: body.mimeType,
    maxBytes: limits.sessionFileMaxBytes,
  });
  return NextResponse.json(toSessionFileDto(grant), { status: 201 });
});
