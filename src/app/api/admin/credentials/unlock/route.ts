import "server-only";

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { verifyPassword } from "better-auth/crypto";
import { z } from "zod";

import { db } from "@/lib/db";
import { AccountTable } from "@/lib/db/schema";
import {
  grantRevealWindow,
  isCredentialRevealDisabled,
  isUnlockRateLimited,
  NO_STORE_HEADERS,
  recordUnlockFailure,
} from "@/lib/credentials/reveal-session";
import { ApiError, withAdmin } from "@/lib/http/route-handlers";
import { nonEmptyString, parseBody } from "@/lib/http/validation";

const ROUTE = "/api/admin/credentials/unlock";

const unlockSchema = z.object({
  password: nonEmptyString,
});

export const POST = withAdmin(ROUTE, async ({ req, session, log }) => {
  if (isCredentialRevealDisabled()) {
    throw new ApiError("FORBIDDEN", 403, "Credential reveal is disabled on this server.");
  }

  const userId = session.user.id;
  if (isUnlockRateLimited(userId)) {
    throw new ApiError(
      "TOO_MANY_REQUESTS",
      429,
      "Too many failed password attempts. Please try again in a minute.",
    );
  }

  const { password } = await parseBody(req, unlockSchema);

  const [account] = await db
    .select({ password: AccountTable.password })
    .from(AccountTable)
    .where(
      and(
        eq(AccountTable.userId, userId),
        eq(AccountTable.providerId, "credential"),
      ),
    )
    .limit(1);

  const valid =
    typeof account?.password === "string" &&
    (await verifyPassword({ hash: account.password, password }));

  if (!valid) {
    recordUnlockFailure(userId);
    log.warn({ event: "credential_reveal_unlock_failed", userId }, "credential reveal unlock failed");
    throw new ApiError("FORBIDDEN", 403, "Incorrect password.");
  }

  const expiresAt = grantRevealWindow(session.session.id, userId);
  log.info({ event: "credential_reveal_unlocked", userId, expiresAt }, "credential reveal unlocked");

  return NextResponse.json(
    { unlocked: true, expiresAt },
    { headers: NO_STORE_HEADERS },
  );
});
