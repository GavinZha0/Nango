// Frozen WebSocket RPC, Shared State, and Local Auth protocol contracts.
// See docs/01-architecture/protocol-and-gateway.md.
import { z } from "zod";
import type { OutboxRecord } from "./contracts.js";
import type { CanonicalEvent } from "./events.js";

// --- Shared State (UI -> Runtime read-only snapshot) ---
export const WorkspaceContextSchema = z.object({
  view: z.string().min(1),
  path: z.string().optional(),
  resourceType: z.string().optional(),
  resourceId: z.string().nullable().optional(),
  isReadOnly: z.boolean().optional(),
  draft: z.record(z.string(), z.unknown()).optional(),
  summary: z.string().optional(),
});
export type WorkspaceContext = z.infer<typeof WorkspaceContextSchema>;

export const MessageAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative(),
  blobPath: z.string().regex(/^\d{4}-\d{2}\/[a-f0-9]{64}$/),
});

// --- Client -> Server WebSocket RPC messages ---
export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }),
  z.object({
    type: z.literal("session.create"),
    requestId: z.string().optional(),
    activeAgentId: z.string().optional(),
    workingDir: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal("session.subscribe"),
    requestId: z.string().optional(),
    sessionId: z.string().min(1),
    afterEventId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("run.start"),
    requestId: z.string().optional(),
    clientRequestId: z.string().min(1).max(120).optional(),
    answersInteractionId: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    title: z.string().optional(),
    goal: z.string(),
    attachments: z.array(MessageAttachmentSchema).max(5).optional(),
    strategy: z.enum(["react", "plan_execute", "supervisor", "codeflow", "external"]).optional(),
    approvalMode: z.enum(["auto", "never"]).optional(),
    workingDir: z.string().nullable().optional(),
    timezone: z.string().min(1).max(100).optional(),
    workspaceContext: WorkspaceContextSchema.optional(),
  }),
  z.object({
    type: z.literal("steering.send"),
    requestId: z.string().optional(),
    sessionId: z.string().min(1),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal("followup.send"),
    requestId: z.string().optional(),
    sessionId: z.string().min(1),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal("interaction.resolve"),
    requestId: z.string().optional(),
    interactionId: z.string().min(1),
    decision: z.unknown(),
  }),
  z.object({
    type: z.literal("task.cancel"),
    requestId: z.string().optional(),
    taskId: z.string().min(1),
  }),
  z.object({
    type: z.literal("task.retry"),
    requestId: z.string().optional(),
    taskId: z.string().min(1),
  }),
  z.object({
    type: z.literal("board.get"),
    requestId: z.string().optional(),
    sessionId: z.string().optional(),
  }),
  z.object({
    type: z.literal("client_tool.result"),
    callId: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

// --- Server -> Client WebSocket push frames ---
export type WsServerMessage =
  | { type: "pong" }
  | { type: "rpc.ack"; requestId: string; ok: true; data?: unknown }
  | { type: "rpc.ack"; requestId: string; ok: false; code: string; error: string }
  | { type: "event"; event: CanonicalEvent }
  | {
      type: "workspace.updated";
      loadedAt: string;
      counts: { agents: number; teams: number; skills: number; mcpServers: number };
    }
  | { type: "mcp.health"; servers: unknown[] }
  | { type: "notification"; notification: OutboxRecord }
  | {
      type: "client_tool.request";
      callId: string;
      sessionId: string;
      taskId: string;
      name: string;
      args: unknown;
    }
  | { type: "error"; code: string; message: string };

// --- Local & Small-Team Auth REST contracts ---
export const UserRoleSchema = z.enum(["admin", "member"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export interface PublicUserRecord {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  mustChangePassword: boolean;
  disabled: boolean;
  createdAt: string;
}

export const AuthSetupRequestSchema = z.object({
  email: z.string().trim().email("Valid email is required").max(120),
  displayName: z.string().trim().min(1, "Name is required").max(60),
  password: z.string().min(6, "Password must be at least 6 characters"),
});
export type AuthSetupRequest = z.infer<typeof AuthSetupRequestSchema>;

export const AuthLoginRequestSchema = z.object({
  email: z.string().trim().email("Valid email is required").max(120),
  password: z.string().min(1, "Password is required"),
});
export type AuthLoginRequest = z.infer<typeof AuthLoginRequestSchema>;

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(6, "New password must be at least 6 characters"),
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const CreateUserRequestSchema = z.object({
  email: z.string().trim().email("Valid email is required").max(120),
  displayName: z.string().trim().min(1, "Name is required").max(60),
  tempPassword: z.string().min(6, "Temporary password must be at least 6 characters"),
  role: UserRoleSchema.optional(),
});
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;

export const UpdateUserRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  role: UserRoleSchema.optional(),
  disabled: z.boolean().optional(),
});
export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>;

export const ResetPasswordRequestSchema = z.object({
  tempPassword: z.string().min(6, "Temporary password must be at least 6 characters").optional(),
});
export type ResetPasswordRequest = z.infer<typeof ResetPasswordRequestSchema>;

export interface AuthStatusResponse {
  initialized: boolean;
  authenticated: boolean;
  userId?: string;
  email?: string;
  displayName?: string;
  role?: UserRole;
  mustChangePassword?: boolean;
}
