import "server-only";

import { NextResponse } from "next/server";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/lib/db";
import { BuiltinAgentTable, BuiltinAgentToolTable } from "@/lib/db/schema";
import { ApiError, withEditor, withSession } from "@/lib/http/route-handlers";
import { filterVisibleKbCollectionIds } from "@/lib/kb/access";
import { isEditor, visibilitySql } from "@/lib/auth/permissions";
import {
  isUniqueViolation,
  nonEmptyString,
  optionalTrimmedString,
  parseBody,
  uuidString,
} from "@/lib/http/validation";
import {
  SUPERVISOR_DESCRIPTION,
  SUPERVISOR_NAME,
  SUPERVISOR_PROMPT,
} from "@/lib/constants/supervisor";
import {
  SUPERVISOR_TOOL_NAME_SET,
  SUPERVISOR_TOOL_NAMES,
} from "@/lib/runner/supervisor-tools.server";
import type { AgentRole } from "@/lib/db/schema";
import { resolveSharedStateEnabled } from "@/lib/types/builtin-agent";

const ROUTE = "/api/builtin-agents";

// GET /api/builtin-agents
// Returns the caller's own agents + all public agents, with tool/skill counts.

export const GET = withSession(ROUTE, async ({ req, session }) => {
  const url = new URL(req.url);
  const rawRole = url.searchParams.get("role");
  const parsed = rawRole ? z.enum(["supervisor", "secretary", "evaluator", "tester"]).safeParse(rawRole) : null;
  const roleParam: AgentRole | null = parsed?.success ? parsed.data : null;
  const canAccessTester = isEditor(session);
  const rows = await db
    .select({
      id: BuiltinAgentTable.id,
      role: BuiltinAgentTable.role,
      icon: BuiltinAgentTable.icon,
      name: BuiltinAgentTable.name,
      description: BuiltinAgentTable.description,
      model: BuiltinAgentTable.model,
      modelProvider: BuiltinAgentTable.modelProvider,
      prompt: BuiltinAgentTable.prompt,
      temperature: BuiltinAgentTable.temperature,
      maxTokens: BuiltinAgentTable.maxTokens,
      maxSteps: BuiltinAgentTable.maxSteps,
      memoryEnabled: BuiltinAgentTable.memoryEnabled,
      memoryWindowSize: BuiltinAgentTable.memoryWindowSize,
      enabled: BuiltinAgentTable.enabled,
      visibility: BuiltinAgentTable.visibility,
      createdBy: BuiltinAgentTable.createdBy,
      createdAt: BuiltinAgentTable.createdAt,
      updatedAt: BuiltinAgentTable.updatedAt,
      credentialId: BuiltinAgentTable.credentialId,
      toolApprovalMode: BuiltinAgentTable.toolApprovalMode,
      sharedStateEnabled: BuiltinAgentTable.sharedStateEnabled,
      generativeUiEnabled: BuiltinAgentTable.generativeUiEnabled,
      // Total number of tool rows attached to this agent
      toolCount: sql<number>`(
        select count(*)::int from builtin_agent_tool
        where builtin_agent_tool.agent_id = "builtin_agent"."id"
      )`,
      // Number of skill-type tool rows
      skillCount: sql<number>`(
        select count(*)::int from builtin_agent_tool
        where builtin_agent_tool.agent_id = "builtin_agent"."id"
          and builtin_agent_tool.tool_type = 'skill'
      )`,
    })
    .from(BuiltinAgentTable)
    .where(
      and(
        visibilitySql(
          session,
          BuiltinAgentTable.visibility,
          BuiltinAgentTable.createdBy,
        ),
        roleParam ? eq(BuiltinAgentTable.role, roleParam) : undefined,
        !canAccessTester
          ? or(
              isNull(BuiltinAgentTable.role),
              ne(BuiltinAgentTable.role, "tester"),
            )
          : undefined,
      )
    )
    .orderBy(desc(BuiltinAgentTable.createdAt));

  return NextResponse.json(rows);
});

// POST /api/builtin-agents

// Keep in sync with the identical schema in `[id]/route.ts`.
const boundToolSchema = z.object({
  toolType: z.enum([
    "mcp_server",
    "mcp_tool",
    "skill",
    "builtin_tool",
    "datasource",
    "ssh_server",
    "calendar",
    "knowledge",
  ]),
  mcpServerId: uuidString.nullable().optional(),
  mcpToolName: z.string().nullable().optional(),
  skillId: uuidString.nullable().optional(),
  builtinTool: z.string().nullable().optional(),
  dataSourceId: uuidString.nullable().optional(),
  sshServerId: uuidString.nullable().optional(),
  calendarCredentialId: uuidString.nullable().optional(),
  kbCollectionId: uuidString.nullable().optional(),
});

const createSchema = z.object({
  name: nonEmptyString,
  description: optionalTrimmedString.optional(),
  /** System-agent role; `null` / omitted = regular agent. For
   *  `supervisor` the server overwrites name / description / prompt
   *  with canonical values regardless of what the client sent. */
  role: z.enum(["supervisor", "secretary", "evaluator", "tester"]).nullable().optional(),
  /** Optional emoji glyph for visual identification.
   *  Stored as a raw Unicode character (1-4 codepoints). */
  icon: z.string().max(8).nullable().optional(),
  model: nonEmptyString,
  modelProvider: nonEmptyString,
  credentialId: uuidString,
  prompt: optionalTrimmedString.optional(),
  temperature: z.number().min(0).max(1).nullable().optional(),
  maxTokens: z.number().int().positive().nullable().optional(),
  maxSteps: z.number().int().min(5).optional(),
  toolApprovalMode: z.enum(["always", "auto", "never"]).optional(),
  sharedStateEnabled: z.boolean().optional(),
  generativeUiEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  memoryWindowSize: z.number().int().positive().nullable().optional(),
  visibility: z.enum(["private", "public"]).optional(),
  /** Initial tool bindings. Supervisor-injected names in
   *  `SUPERVISOR_TOOL_NAMES` are dropped from client input
   *  (server-managed). */
  tools: z.array(boundToolSchema).optional(),
});



export const POST = withEditor(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, createSchema);
  const role: AgentRole | null = body.role ?? null;
  const isSupervisor: boolean = role === "supervisor";

  // Supervisor identity is server-managed; see lib/constants/supervisor.ts.
  const finalName: string = isSupervisor ? SUPERVISOR_NAME : body.name;
  const finalDescription: string | null = isSupervisor
    ? SUPERVISOR_DESCRIPTION
    : body.description ?? null;
  const finalPrompt: string | null = isSupervisor
    ? SUPERVISOR_PROMPT
    : body.prompt ?? null;

  // Default newly created non-supervisor agents to `read_file` when the caller
  // omits `tools` entirely; an explicit `tools: []` is honored as empty.
  const rawTools =
    body.tools !== undefined
      ? body.tools
      : isSupervisor
        ? []
        : [{ toolType: "builtin_tool" as const, builtinTool: "read_file" }];

  // Strip supervisor-injected builtin tool names from client input. The KB
  // bind filter runs inside the transaction below (docs/kb.md).
  const userTools = rawTools.filter(
    (t) =>
      t.toolType !== "builtin_tool"
      || (t.builtinTool !== null
        && t.builtinTool !== undefined
        && !SUPERVISOR_TOOL_NAME_SET.has(t.builtinTool)),
  );

  try {
    const row = await db.transaction(async (tx) => {
      // The bind filter decides which knowledge rows survive, on the same
      // connection as the write so a collection that turns private, disabled,
      // or is deleted mid-save cannot slip a stale grant between the read and
      // the insert. Ids that fail are dropped rather than rejected — the
      // picker cannot render them, so a rejection would make the request
      // unfixable.
      const bindableKbIds: Set<string> = await filterVisibleKbCollectionIds(
        userTools
          .filter((t) => t.toolType === "knowledge" && t.kbCollectionId)
          .map((t) => t.kbCollectionId as string),
        session,
        tx,
      );
      const keptTools = userTools.filter(
        (t) =>
          t.toolType !== "knowledge"
          || !t.kbCollectionId
          || bindableKbIds.has(t.kbCollectionId),
      );

      const [agent] = await tx
        .insert(BuiltinAgentTable)
        .values({
          role,
          name: finalName,
          description: finalDescription,
          icon: body.icon ?? null,
          model: body.model,
          modelProvider: body.modelProvider,
          credentialId: body.credentialId,
          prompt: finalPrompt,
          temperature: body.temperature != null ? String(body.temperature) : null,
          maxTokens: body.maxTokens ?? null,
          maxSteps: body.maxSteps ?? 30,
          toolApprovalMode: body.toolApprovalMode ?? "auto",
          sharedStateEnabled: resolveSharedStateEnabled({ sharedStateEnabled: body.sharedStateEnabled, role }),
          generativeUiEnabled: body.generativeUiEnabled ?? false,
          memoryEnabled: body.memoryEnabled ?? false,
          memoryWindowSize: body.memoryWindowSize ?? null,
          enabled: true,
          visibility: body.visibility ?? "private",
          createdBy: session.user.id,
        })
        .returning();

      // Insert user-supplied bindings (already stripped of supervisor-injected
      // tool names and of knowledge ids that could not be granted).
      if (keptTools.length > 0) {
        await tx.insert(BuiltinAgentToolTable).values(
          keptTools.map((t, i) => ({
            agentId: agent.id,
            toolType: t.toolType,
            mcpServerId: t.mcpServerId ?? null,
            mcpToolName: t.mcpToolName ?? null,
            skillId: t.skillId ?? null,
            builtinTool: t.builtinTool ?? null,
            dataSourceId: t.dataSourceId ?? null,
            sshServerId: t.sshServerId ?? null,
            calendarCredentialId: t.calendarCredentialId ?? null,
            kbCollectionId: t.kbCollectionId ?? null,
            order: i,
          })),
        );
      }

      // Supervisor self-injected tools — order 1000+ matches PATCH path.
      if (isSupervisor) {
        await tx.insert(BuiltinAgentToolTable).values(
          SUPERVISOR_TOOL_NAMES.map((name, i) => ({
            agentId: agent.id,
            toolType: "builtin_tool",
            builtinTool: name,
            order: 1000 + i,
          })),
        );
      }
      return agent;
    });

    return NextResponse.json(row, { status: 201 });
  } catch (err) {
    if (isUniqueViolation(err)) {
      // Per-role uniqueness — surface a role-aware message.
      const message: string =
        role === "secretary"
          ? "You already have a Secretary agent. Delete it first to designate a new one."
          : "You already have a Nango (Supervisor agent). Delete it first to designate a new one.";
      throw new ApiError("CONFLICT", 409, message);
    }
    throw err;
  }
});
