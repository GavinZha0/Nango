// Structured credential vault contracts (secrets stay encrypted at rest; UI only sees keyPreview).
import { z } from "zod";

export const CredentialServiceTypeSchema = z.enum([
  "llm",
  "mcp",
  "openapi",
  "agent",
  "datasource",
  "ssh",
  "testing",
  "notification",
  "voice",
  "other",
]);
export type CredentialServiceType = z.infer<typeof CredentialServiceTypeSchema>;

export const CredentialAuthTypeSchema = z.enum([
  "none",
  "api_key",
  "bearer_token",
  "basic_auth",
  "private_key",
  "oauth_client",
  "oauth2_pkce",
  "token_server",
  "mtls",
]);
export type CredentialAuthType = z.infer<typeof CredentialAuthTypeSchema>;

export const LlmApiProtocolSchema = z.enum(["openai-compatible", "anthropic"]);
export type LlmApiProtocol = z.infer<typeof LlmApiProtocolSchema>;

export const CredentialMetadataSchema = z.object({
  apiProtocol: LlmApiProtocolSchema.optional(),
  baseUrl: z.string().optional(),
  headerName: z.string().optional(),
  queryParamName: z.string().optional(),
  envName: z.string().optional(),
  username: z.string().optional(),
  clientId: z.string().optional(),
  authUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  scopes: z.array(z.string()).optional(),
  tokenField: z.string().optional(),
  ttlSec: z.number().int().positive().optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  expiresAt: z.string().optional(),
  ownerUserId: z.string().optional(),
  agentIds: z.array(z.string()).optional(),
  description: z.string().optional(),
  keyPreview: z.string().optional(),
});
export type CredentialMetadata = z.infer<typeof CredentialMetadataSchema>;

export const CreateCredentialRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  serviceType: CredentialServiceTypeSchema,
  authType: CredentialAuthTypeSchema.default("api_key"),
  provider: z.string().trim().min(1).max(60),
  payload: z.record(z.string(), z.string()).default({}),
  metadata: CredentialMetadataSchema.omit({ keyPreview: true }).optional(),
});
export type CreateCredentialRequest = z.infer<typeof CreateCredentialRequestSchema>;

export const UpdateCredentialRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  authType: CredentialAuthTypeSchema.optional(),
  provider: z.string().trim().min(1).max(60).optional(),
  payload: z.record(z.string(), z.string()).optional(),
  metadata: CredentialMetadataSchema.omit({ keyPreview: true }).optional(),
});
export type UpdateCredentialRequest = z.infer<typeof UpdateCredentialRequestSchema>;

export const UnlockCredentialsRequestSchema = z.object({
  password: z.string().min(1, "Password is required"),
});
export type UnlockCredentialsRequest = z.infer<typeof UnlockCredentialsRequestSchema>;

export const ProbeCredentialRequestSchema = z.object({
  baseUrl: z.string().url("Valid Base URL is required"),
  secret: z.string().optional(),
  provider: z.string().optional(),
  apiProtocol: LlmApiProtocolSchema.optional(),
});
export type ProbeCredentialRequest = z.infer<typeof ProbeCredentialRequestSchema>;

export interface PublicCredentialRecord {
  id: string;
  name: string;
  serviceType: CredentialServiceType;
  authType: CredentialAuthType;
  provider: string;
  metadata: CredentialMetadata;
  createdAt: string;
  updatedAt: string;
}

export function extractPrimarySecret(
  authType: CredentialAuthType,
  payload: Record<string, string> | undefined,
): string {
  if (!payload || authType === "none") return "";
  if (authType === "api_key") return payload.key ?? "";
  if (authType === "bearer_token") return payload.token ?? "";
  if (authType === "basic_auth") return payload.password ?? "";
  if (authType === "private_key") return payload.privateKey ?? "";
  if (authType === "oauth_client") return payload.clientSecret ?? "";
  if (authType === "oauth2_pkce") return payload.accessToken ?? "";
  if (authType === "token_server") return payload.secret ?? payload.key ?? payload.token ?? "";
  if (authType === "mtls") return payload.clientKeyPem ?? "";
  return "";
}
