import "server-only";

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/lib/db";
import {
  CredentialTable,
  CREDENTIAL_SERVICE_TYPES,
} from "@/lib/db/schema";
import {
  decrypt,
  encrypt,
  extractKeyPreview,
  extractPublicMetadata,
} from "@/lib/credentials/crypto";
import { getCredentialDeleteBlockers } from "@/lib/credentials/usage";
import { invalidateForCredentialChange } from "@/lib/cache/invalidation";
import { ApiError, withAdmin } from "@/lib/http/route-handlers";
import {
  nonEmptyString,
  optionalTrimmedString,
  parseBody,
} from "@/lib/http/validation";

const ROUTE = "/api/admin/credentials/[id]";

// PATCH /api/admin/credentials/[id]

const credentialServiceTypeEnum = z.enum(CREDENTIAL_SERVICE_TYPES);

const updateSchema = z
  .object({
    name: nonEmptyString.optional(),
    serviceType: credentialServiceTypeEnum.optional(),
    provider: optionalTrimmedString.optional(),
    restUrl: optionalTrimmedString.optional(),
    agentIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    description: optionalTrimmedString.optional(),
    enabled: z.boolean().optional(),
    /** If provided, the payload is re-encrypted and keyPreview is refreshed. */
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const PATCH = withAdmin<{ id: string }>(
  ROUTE,
  async ({ req, params, session }) => {
    const { id } = params;
    const body = await parseBody(req, updateSchema);

    // Build the update object with only provided fields. updatedBy
    // tracks the admin who last touched this credential (multi-admin
    // deployments). See docs/rbac.md.
    const updates: Partial<typeof CredentialTable.$inferInsert> = {
      updatedAt: new Date(),
      updatedBy: session.user.id,
    };

    if (body.name !== undefined) updates.name = body.name;
    if (body.serviceType !== undefined) updates.serviceType = body.serviceType;
    if (body.provider !== undefined) updates.provider = body.provider;
    if (body.restUrl !== undefined) updates.restUrl = body.restUrl;
    if (body.enabled !== undefined) updates.enabled = body.enabled;

    const row = await db.transaction(async (tx) => {
      if (body.payload || body.agentIds !== undefined || body.description !== undefined) {
        const [existing] = await tx
          .select({
            encryptedPayload: CredentialTable.encryptedPayload,
            metadata: CredentialTable.metadata,
          })
          .from(CredentialTable)
          .where(eq(CredentialTable.id, id))
          .limit(1);

        if (!existing) {
          throw new ApiError("NOT_FOUND", 404, "Credential not found.");
        }

        const nextMetadata = { ...(existing.metadata ?? {}) };

        if (body.payload) {
          let mergedPayload = body.payload;

          if (existing.encryptedPayload) {
            try {
              const oldPayload = decrypt(existing.encryptedPayload);
              mergedPayload = { ...oldPayload, ...body.payload };
            } catch {
              throw new ApiError(
                "INTERNAL",
                500,
                "Failed to decrypt existing credential payload. Please verify CREDENTIAL_ENCRYPTION_KEYRING configuration.",
              );
            }
          }

          updates.encryptedPayload = encrypt(mergedPayload);
          nextMetadata.keyPreview = extractKeyPreview(mergedPayload);
          Object.assign(nextMetadata, extractPublicMetadata(mergedPayload));
        }

        if (body.agentIds !== undefined) {
          const unique = Array.from(
            new Set(body.agentIds.map((s) => s.trim()).filter(Boolean)),
          );
          if (unique.length > 0) {
            nextMetadata.agentIds = unique;
          } else {
            delete nextMetadata.agentIds;
          }
        }

        if (body.description !== undefined) {
          if (body.description) {
            nextMetadata.description = body.description;
          } else {
            delete nextMetadata.description;
          }
        }

        updates.metadata = nextMetadata;
      }

      const [updatedRow] = await tx
        .update(CredentialTable)
        .set(updates)
        .where(eq(CredentialTable.id, id))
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

      if (!updatedRow) {
        throw new ApiError("NOT_FOUND", 404, "Credential not found.");
      }

      return updatedRow;
    });

    // Credential payload or enabled-state changes can affect builtin agent
    // runtimes — drop only the AgentSpec / MCP entries that reference this
    // credential, not the whole world.
    await invalidateForCredentialChange(id);

    return NextResponse.json(row);
  },
);

// DELETE /api/admin/credentials/[id]

export const DELETE = withAdmin<{ id: string }>(
  ROUTE,
  async ({ params }) => {
    const { id } = params;

    const usages = await getCredentialDeleteBlockers(id);

    if (usages.length > 0) {
      const summary = usages.map((u) => `${u.count} ${u.label}`).join(", ");
      // 409 CONFLICT carries the per-table breakdown in `details.usages`
      // so the admin UI can render exactly what depends on the credential.
      throw new ApiError(
        "CONFLICT",
        409,
        `This credential is in use by ${summary}. Remove or reassign them before deleting.`,
        { usages },
      );
    }

    const [deleted] = await db
      .delete(CredentialTable)
      .where(eq(CredentialTable.id, id))
      .returning({ id: CredentialTable.id });

    if (!deleted) {
      throw new ApiError("NOT_FOUND", 404, "Credential not found.");
    }

    await invalidateForCredentialChange(id);

    return new NextResponse(null, { status: 204 });
  },
);
