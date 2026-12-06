import "server-only";

import { NextResponse } from "next/server";

import { getChatAttachmentLimits } from "@/lib/chat/attachments.server";
import {
  saveWebSessionFile,
  toSessionFileDto,
} from "@/lib/chat/session-files.server";
import { ApiError, withSession } from "@/lib/http/route-handlers";

const ROUTE = "/api/chat/session-files/upload";

/**
 * POST /api/chat/session-files/upload
 *
 * Web / Docker attachment upload: stores a large text or PDF/Office file inside
 * a per-user isolated temp directory (outside `host.file.root`) and returns a
 * `nango-session-file://<id>` reference for CopilotKit `onUpload`.
 */
export const POST = withSession(ROUTE, async ({ req, session }) => {
  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    throw new ApiError("VALIDATION_FAILED", 400, "Expected multipart/form-data.");
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    throw new ApiError("VALIDATION_FAILED", 400, "Missing `file` field in upload.");
  }

  const limits = getChatAttachmentLimits();
  if (file.size > limits.sessionFileMaxBytes) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      `File "${file.name}" exceeds the ${Math.round(limits.sessionFileMaxBytes / (1024 * 1024))} MB limit.`,
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const grant = await saveWebSessionFile({
    userId: session.user.id,
    filename: file.name,
    bytes,
    mimeType: file.type,
    maxBytes: limits.sessionFileMaxBytes,
  });
  return NextResponse.json(toSessionFileDto(grant), { status: 201 });
});
