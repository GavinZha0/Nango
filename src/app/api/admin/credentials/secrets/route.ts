import "server-only";

import { NextResponse } from "next/server";

import { db } from "@/lib/db";
import { CredentialTable } from "@/lib/db/schema";
import { decrypt } from "@/lib/credentials/crypto";
import {
  getRevealWindowExpiry,
  isCredentialRevealDisabled,
  NO_STORE_HEADERS,
} from "@/lib/credentials/reveal-session";
import { ApiError, withAdmin } from "@/lib/http/route-handlers";

const ROUTE = "/api/admin/credentials/secrets";

export const GET = withAdmin(ROUTE, async ({ session, log }) => {
  if (isCredentialRevealDisabled()) {
    throw new ApiError("FORBIDDEN", 403, "Credential reveal is disabled on this server.");
  }

  const userId = session.user.id;
  const expiresAt = getRevealWindowExpiry(session.session.id, userId);
  if (expiresAt === null) {
    throw new ApiError(
      "FORBIDDEN",
      403,
      "Credential secrets are locked. Re-authenticate to unlock.",
    );
  }

  const rows = await db
    .select({
      id: CredentialTable.id,
      encryptedPayload: CredentialTable.encryptedPayload,
    })
    .from(CredentialTable);

  const secrets: Record<string, Record<string, unknown>> = {};
  for (const row of rows) {
    try {
      secrets[row.id] = decrypt(row.encryptedPayload);
    } catch {
      log.warn({ event: "credential_secret_decrypt_failed", credentialId: row.id }, "failed to decrypt credential");
    }
  }

  log.info(
    { event: "credential_secrets_read", userId, count: Object.keys(secrets).length },
    "admin read decrypted credentials",
  );

  return NextResponse.json({ expiresAt, secrets }, { headers: NO_STORE_HEADERS });
});
