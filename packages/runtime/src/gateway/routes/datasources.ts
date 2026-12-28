import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getDataSourceDriver, type DataSourceAuthMaterial } from "@nango/domain-datasource";
import { alphabeticCompare, DataSourceConfigSchema, type DataSourceConfig } from "@nango/shared";
import type { Hono } from "hono";
import type { CredentialVault } from "../../credentials/vault.js";
import { deleteDataSourceConfig, saveDataSourceConfig } from "../../workspace/writer.js";
import type { GatewayRouteContext } from "../server.js";

function schemaSnapshotPath(ctx: GatewayRouteContext, id: string): string {
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const dataDir = dirname(ctx.kernel.blobs.rootDir);
  return join(dataDir, "cache", "datasource", "schema", `${safeId}.json`);
}

function readSchemaSnapshot(
  ctx: GatewayRouteContext,
  id: string,
): { tables: string[]; fetchedAt: string | null } {
  const filePath = schemaSnapshotPath(ctx, id);
  if (!existsSync(filePath)) return { tables: [], fetchedAt: null };
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      tables?: unknown;
      fetchedAt?: unknown;
    };
    return {
      tables: Array.isArray(raw.tables) ? raw.tables.map(String) : [],
      fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : null,
    };
  } catch {
    return { tables: [], fetchedAt: null };
  }
}

function writeSchemaSnapshot(ctx: GatewayRouteContext, id: string, tables: string[]): string {
  const filePath = schemaSnapshotPath(ctx, id);
  const fetchedAt = new Date().toISOString();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ tables, fetchedAt }, null, 2), "utf8");
  return fetchedAt;
}

export function resolveDataSourceAuthFromVault(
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

function assertSafeSqlitePath(
  ctx: GatewayRouteContext,
  provider: string | undefined,
  database: string | undefined,
): string | null {
  if (provider !== "sqlite" || !database?.trim()) return null;
  const abs = resolve(database.trim());
  const decision = ctx.kernel.security.evaluateToolCall({
    toolName: "datasource_sqlite",
    args: { path: abs },
    agentId: "system",
    unattended: false,
    workingDir: dirname(abs),
    isWrite: false,
  });
  return decision.action === "deny" ? decision.reason : null;
}

export function registerDataSourceRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.get("/api/workspace/data-sources", (c) => {
    const items = [...ctx.workspace.getSnapshot().dataSources.values()].sort((a, b) =>
      alphabeticCompare(a.name, b.name),
    );
    return c.json({ items });
  });

  app.post("/api/data-sources/test", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<DataSourceConfig> | null;
    if (!body || !body.provider || !body.database?.trim()) {
      return c.json({ code: "INVALID_STATE", error: "provider and database are required" }, 400);
    }
    const parsed = DataSourceConfigSchema.safeParse({
      ...body,
      id: body.id || "probe",
      name: body.name || "probe",
    });
    if (!parsed.success) {
      return c.json({ code: "INVALID_STATE", error: parsed.error.message }, 400);
    }
    const source = parsed.data;
    const sqliteErr = assertSafeSqlitePath(ctx, source.provider, source.database);
    if (sqliteErr) return c.json({ ok: false, latencyMs: 0, error: sqliteErr }, 403);
    const auth =
      source.provider === "sqlite"
        ? null
        : resolveDataSourceAuthFromVault(ctx.vault, source.credentialRef, ctx.getRequestUserId(c));
    if (source.provider !== "sqlite" && !auth) {
      return c.json({
        ok: false,
        latencyMs: 0,
        error: `Credential '${source.credentialRef ?? ""}' not found or missing username/password (requires Basic Auth).`,
      });
    }
    const driver = getDataSourceDriver(source.provider);
    const result = await driver.testConnection(source, auth);
    return c.json(result);
  });

  app.get("/api/data-sources/:id/tables", (c) => {
    return c.json(readSchemaSnapshot(ctx, c.req.param("id")));
  });

  app.post("/api/data-sources/tables", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<DataSourceConfig> | null;
    if (!body || !body.provider || !body.database?.trim()) {
      return c.json({ code: "INVALID_STATE", error: "provider and database are required" }, 400);
    }
    const parsed = DataSourceConfigSchema.safeParse({
      ...body,
      id: body.id || "probe",
      name: body.name || "probe",
      tableAllowlist: [],
      tableDenylist: [],
    });
    if (!parsed.success) {
      return c.json({ code: "INVALID_STATE", error: parsed.error.message }, 400);
    }
    const source = parsed.data;
    const sqliteErr = assertSafeSqlitePath(ctx, source.provider, source.database);
    if (sqliteErr) return c.json({ code: "POLICY_DENIED", error: sqliteErr }, 403);
    const auth =
      source.provider === "sqlite"
        ? null
        : resolveDataSourceAuthFromVault(ctx.vault, source.credentialRef, ctx.getRequestUserId(c));
    if (source.provider !== "sqlite" && !auth) {
      return c.json({ code: "INVALID_STATE", error: "Valid Basic Auth credential required." }, 400);
    }
    try {
      const driver = getDataSourceDriver(source.provider);
      const schema = await driver.describeSchema(source, auth);
      const tables = schema.tables.map((t) => t.name);
      const fetchedAt =
        body.id && body.id !== "probe"
          ? writeSchemaSnapshot(ctx, body.id, tables)
          : new Date().toISOString();
      return c.json({ tables, fetchedAt });
    } catch (err) {
      return c.json(
        { code: "UPSTREAM_ERROR", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.put("/api/workspace/data-sources/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<
      Omit<DataSourceConfig, "id">
    > | null;
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const id = c.req.param("id");
    const sqliteErr = assertSafeSqlitePath(ctx, body.provider, body.database);
    if (sqliteErr) return c.json({ code: "POLICY_DENIED", error: sqliteErr }, 403);
    try {
      const saved = saveDataSourceConfig(ctx.workspace.rootDir, id, body);
      ctx.workspace.reload();
      return c.json({ item: saved });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/workspace/data-sources/:id", (c) => {
    const id = c.req.param("id");
    deleteDataSourceConfig(ctx.workspace.rootDir, id);
    rmSync(schemaSnapshotPath(ctx, id), { force: true });
    ctx.workspace.reload();
    return c.json({ ok: true });
  });
}
