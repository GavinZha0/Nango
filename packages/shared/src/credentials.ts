// Credential vault contracts (secrets never leave the server; UI only sees keyPreview).
import { z } from "zod";

export const CredentialServiceTypeSchema = z.enum([
  "llm",
  "mcp",
  "agent",
  "datasource",
  "ssh",
  "other",
]);
export type CredentialServiceType = z.infer<typeof CredentialServiceTypeSchema>;

export const CredentialMetadataSchema = z.object({
  baseUrl: z.string().optional(),
  defaultModel: z.string().optional(),
  headerName: z.string().optional(),
  envName: z.string().optional(),
  username: z.string().optional(),
  keyPreview: z.string().optional(),
});
export type CredentialMetadata = z.infer<typeof CredentialMetadataSchema>;

export const CreateCredentialRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  serviceType: CredentialServiceTypeSchema,
  provider: z.string().trim().min(1).max(60),
  secret: z.string().min(1),
  metadata: CredentialMetadataSchema.omit({ keyPreview: true }).optional(),
});
export type CreateCredentialRequest = z.infer<typeof CreateCredentialRequestSchema>;

export const UpdateCredentialRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  provider: z.string().trim().min(1).max(60).optional(),
  secret: z.string().min(1).optional(),
  metadata: CredentialMetadataSchema.omit({ keyPreview: true }).optional(),
});
export type UpdateCredentialRequest = z.infer<typeof UpdateCredentialRequestSchema>;

export const RevealCredentialRequestSchema = z.object({
  password: z.string().min(1, "Password is required"),
});
export type RevealCredentialRequest = z.infer<typeof RevealCredentialRequestSchema>;

export interface PublicCredentialRecord {
  id: string;
  name: string;
  serviceType: CredentialServiceType;
  provider: string;
  metadata: CredentialMetadata;
  createdAt: string;
  updatedAt: string;
}
