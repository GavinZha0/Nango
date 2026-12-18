import "server-only";

import { NextResponse } from "next/server";
import { asc, desc, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/lib/db";
import {
  CREDENTIAL_SERVICE_TYPES,
  CREDENTIAL_TYPES,
  CredentialTable,
} from "@/lib/db/schema";
import {
  encrypt,
  extractKeyPreview,
  extractPublicMetadata,
  isPublicPayloadField,
} from "@/lib/credentials/crypto";
import { getCredentialUsageCounts } from "@/lib/credentials/usage";
import { invalidateForCredentialChange } from "@/lib/cache/invalidation";
import { ApiError, withAdmin } from "@/lib/http/route-handlers";
import {
  nonEmptyString,
  optionalTrimmedString,
  parseBody,
} from "@/lib/http/validation";

const ROUTE = "/api/admin/credentials";

// GET /api/admin/credentials

export const GET = withAdmin(ROUTE, async () => {
  const [rows, usageCounts] = await Promise.all([
    db
      .select({
        id: CredentialTable.id,
        name: CredentialTable.name,
        type: CredentialTable.type,
        serviceType: CredentialTable.serviceType,
        provider: CredentialTable.provider,
        restUrl: CredentialTable.restUrl,
        metadata: CredentialTable.metadata,
        enabled: CredentialTable.enabled,
        createdAt: CredentialTable.createdAt,
        updatedAt: CredentialTable.updatedAt,
      })
      .from(CredentialTable)
      .orderBy(asc(sql`lower(${CredentialTable.name})`), desc(CredentialTable.createdAt)),
    getCredentialUsageCounts(),
  ]);

  return NextResponse.json(
    rows.map((row) => ({
      ...row,
      usageCount: usageCounts.get(row.id) ?? 0,
    })),
  );
});

// POST /api/admin/credentials

// Derived from the single source of truth in schema.ts to prevent
// drift when new credential types are added (e.g. private_key).
const credentialTypeEnum = z.enum(CREDENTIAL_TYPES);
const credentialServiceTypeEnum = z.enum(CREDENTIAL_SERVICE_TYPES);

const agentIdsSchema = z.array(z.string().trim().min(1).max(128)).max(100).optional();

function normalizeAgentIds(ids?: string[]): string[] | undefined {
  if (!ids) return undefined;
  const unique = Array.from(new Set(ids.map((s) => s.trim()).filter(Boolean)));
  return unique.length > 0 ? unique : undefined;
}

const createSchema = z.object({
  name: nonEmptyString,
  type: credentialTypeEnum,
  serviceType: credentialServiceTypeEnum,
  provider: optionalTrimmedString.optional(),
  restUrl: optionalTrimmedString.optional(),
  agentIds: agentIdsSchema,
  description: optionalTrimmedString.optional(),
  payload: z.record(z.string(), z.unknown()),
});

export const POST = withAdmin(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, createSchema);

  // SECURITY: Require at least one non-empty secret field in the payload (excluding public display fields)
  const hasSecret = Object.entries(body.payload).some(
    ([k, v]) => !isPublicPayloadField(k) && typeof v === "string" && v.trim() !== "",
  );
  if (!hasSecret) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      "Credential payload must contain at least one non-empty secret value.",
    );
  }

  const encryptedPayload = encrypt(body.payload);
  const keyPreview = extractKeyPreview(body.payload);
  const publicMetadata = extractPublicMetadata(body.payload);
  const agentIds = normalizeAgentIds(body.agentIds);
  const description = body.description ?? undefined;

  const [row] = await db
    .insert(CredentialTable)
    .values({
      name: body.name,
      type: body.type,
      serviceType: body.serviceType,
      provider: body.provider ?? null,
      restUrl: body.restUrl ?? null,
      encryptedPayload,
      metadata: {
        keyPreview,
        ...publicMetadata,
        ...(agentIds ? { agentIds } : {}),
        ...(description ? { description } : {}),
      },
      enabled: true,
      createdBy: session.user.id,
    })
    .returning({
      id: CredentialTable.id,
      name: CredentialTable.name,
      type: CredentialTable.type,
      serviceType: CredentialTable.serviceType,
      provider: CredentialTable.provider,
      restUrl: CredentialTable.restUrl,
      metadata: CredentialTable.metadata,
      enabled: CredentialTable.enabled,
      createdAt: CredentialTable.createdAt,
      updatedAt: CredentialTable.updatedAt,
    });

  await invalidateForCredentialChange(row.id);

  return NextResponse.json(row, { status: 201 });
});
