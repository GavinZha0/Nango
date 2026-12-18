DELETE FROM "builtin_agent_tool" WHERE "tool_type" = 'calendar';
--> statement-breakpoint
DELETE FROM "credential" WHERE "service_type" = 'calendar';
--> statement-breakpoint
ALTER TABLE "builtin_agent_tool" DROP CONSTRAINT "builtin_agent_tool_calendar_credential_id_credential_id_fk";
--> statement-breakpoint
DROP INDEX "builtin_agent_tool_calendar_credential_idx";--> statement-breakpoint
ALTER TABLE "builtin_agent_tool" DROP COLUMN "calendar_credential_id";
