import {
  normalizeFingerprint,
  type SshAuthMaterial,
  type SshConnectionPool,
} from "@nango/domain-ssh";
import { alphabeticCompare, compileCommandRule, type SshHostConfig } from "@nango/shared";
import type { Hono } from "hono";
import type { CredentialVault } from "../../credentials/vault.js";
import { deleteSshHostConfig, saveSshHostConfig } from "../../workspace/writer.js";
import type { GatewayRouteContext } from "../server.js";

const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=]+$/;

export function resolveSshAuthFromVault(
  vault: CredentialVault | undefined,
  credentialRef: string,
  userId?: string,
): SshAuthMaterial | null {
  if (!vault || !credentialRef.trim()) return null;
  const resolved = vault.resolveSecret(credentialRef.trim(), {
    allowedServiceTypes: ["ssh"],
    userId,
  });
  if (!resolved) return null;
  const { record, payload } = resolved;
  const username = (payload.username ?? record.metadata.username ?? "").trim();
  if (!username) return null;
  if (record.authType === "basic_auth") {
    const password = payload.password ?? "";
    if (!password) return null;
    return { kind: "password", username, password };
  }
  if (record.authType === "private_key") {
    const privateKey = payload.privateKey ?? "";
    if (!privateKey) return null;
    return {
      kind: "privateKey",
      username,
      privateKey,
      ...(payload.passphrase ? { passphrase: payload.passphrase } : {}),
    };
  }
  return null;
}

function validateRegexList(list: readonly string[] | undefined, label: string): string | null {
  if (!list) return null;
  for (const pattern of list) {
    try {
      const compiled = compileCommandRule(pattern);
      void compiled;
    } catch (err) {
      return `Invalid rule in ${label} ('${pattern}'): ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return null;
}

export function registerSshRoutes(
  app: Hono,
  ctx: GatewayRouteContext,
  sshPool?: SshConnectionPool,
): void {
  app.get("/api/workspace/ssh-hosts", (c) => {
    const items = [...ctx.workspace.getSnapshot().sshHosts.values()].sort((a, b) =>
      alphabeticCompare(a.name, b.name),
    );
    return c.json({ items });
  });

  app.post("/api/ssh-hosts/verify", async (c) => {
    if (!sshPool) {
      return c.json({ code: "INVALID_STATE", error: "SSH pool unavailable" }, 503);
    }
    const body = (await c.req.json().catch(() => null)) as {
      host?: string;
      port?: number;
      credentialRef?: string;
      knownHostFingerprint?: string | null;
    } | null;
    if (!body || !body.host?.trim() || !body.credentialRef?.trim()) {
      return c.json({ code: "INVALID_STATE", error: "host and credentialRef are required" }, 400);
    }
    const userId = ctx.getRequestUserId(c);
    const auth = resolveSshAuthFromVault(ctx.vault, body.credentialRef, userId);
    if (!auth) {
      return c.json(
        {
          ok: false,
          fingerprint: null,
          fingerprintChanged: false,
          previousFingerprint: body.knownHostFingerprint ?? null,
          latencyMs: 0,
          error: `Credential '${body.credentialRef}' not found or missing username/secret (requires basic_auth or private_key).`,
        },
        200,
      );
    }
    const result = await sshPool.verifyConnection(
      {
        host: body.host.trim(),
        port: Number(body.port) || 22,
        knownHostFingerprint: body.knownHostFingerprint?.trim() || null,
      },
      auth,
    );
    return c.json(result);
  });

  app.put("/api/workspace/ssh-hosts/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<
      Omit<SshHostConfig, "id">
    > | null;
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const allowErr = validateRegexList(body.commandAllow, "commandAllow");
    if (allowErr) return c.json({ code: "INVALID_STATE", error: allowErr }, 400);
    const denyErr = validateRegexList(body.commandDeny, "commandDeny");
    if (denyErr) return c.json({ code: "INVALID_STATE", error: denyErr }, 400);

    let fingerprint = body.knownHostFingerprint?.trim() || null;
    if (fingerprint) {
      if (!FINGERPRINT_RE.test(fingerprint)) {
        return c.json(
          { code: "INVALID_STATE", error: "knownHostFingerprint must start with 'SHA256:'" },
          400,
        );
      }
      fingerprint = normalizeFingerprint(fingerprint);
    } else if (sshPool && body.host?.trim() && body.credentialRef?.trim()) {
      // Auto-verify and pin host fingerprint when omitted on save.
      const auth = resolveSshAuthFromVault(ctx.vault, body.credentialRef, ctx.getRequestUserId(c));
      if (!auth) {
        return c.json(
          {
            code: "INVALID_STATE",
            error: `SSH credential '${body.credentialRef}' not found or invalid (requires basic_auth or private_key with username).`,
          },
          400,
        );
      }
      const probe = await sshPool.verifyConnection(
        { host: body.host.trim(), port: Number(body.port) || 22, knownHostFingerprint: null },
        auth,
      );
      if (!probe.ok || !probe.fingerprint) {
        return c.json(
          {
            code: "INVALID_STATE",
            error: probe.error ?? "Failed to verify SSH host connection and capture fingerprint.",
          },
          400,
        );
      }
      fingerprint = normalizeFingerprint(probe.fingerprint);
    }

    const id = c.req.param("id");
    try {
      const saved = saveSshHostConfig(ctx.workspace.rootDir, id, {
        ...body,
        knownHostFingerprint: fingerprint,
      });
      sshPool?.evict(id);
      ctx.workspace.reload();
      return c.json({ item: saved });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/workspace/ssh-hosts/:id", (c) => {
    const id = c.req.param("id");
    deleteSshHostConfig(ctx.workspace.rootDir, id);
    sshPool?.evict(id);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });
}
