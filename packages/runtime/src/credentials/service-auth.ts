// Synchronous credential-to-auth-material resolvers and SQLite path guard shared by runtime and routes.
import { dirname, resolve } from "node:path";
import type { DataSourceAuthMaterial } from "@nango/domain-datasource";
import type { SshAuthMaterial } from "@nango/domain-ssh";
import type { SecurityGateway } from "@nango/kernel";
import type { CredentialVault } from "./vault.js";

export function resolveSshAuth(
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

export function resolveDataSourceAuth(
  vault: CredentialVault | undefined,
  credentialRef: string | undefined,
  userId?: string,
): DataSourceAuthMaterial | null {
  if (!vault || !credentialRef?.trim()) return null;
  const resolved = vault.resolveSecret(credentialRef.trim(), {
    allowedServiceTypes: ["datasource"],
    userId,
  });
  if (!resolved) return null;
  const { record, payload } = resolved;
  if (record.authType !== "basic_auth") return null;
  const username = (payload.username ?? record.metadata.username ?? "").trim();
  const password = payload.password ?? "";
  if (!username) return null;
  return { username, password };
}

export function resolveSandboxApiKey(
  vault: CredentialVault | undefined,
  credentialRef: string | undefined,
): string | undefined {
  const ref = credentialRef?.trim();
  if (!vault || !ref) return undefined;
  const resolved = vault.resolveSecret(ref, {
    allowedServiceTypes: ["other", "openapi"],
  });
  return resolved?.payload.apiKey ?? resolved?.payload.token ?? undefined;
}

export function checkSqliteDataSourcePath(
  security: SecurityGateway,
  filePath: string | undefined,
): string | null {
  if (!filePath?.trim()) return null;
  const abs = resolve(filePath.trim());
  const decision = security.evaluateToolCall({
    toolName: "datasource_sqlite",
    args: { path: abs },
    agentId: "system",
    unattended: false,
    workingDir: dirname(abs),
    isWrite: false,
  });
  return decision.action === "deny" ? decision.reason : null;
}
