ALTER TABLE "entity_run" DROP CONSTRAINT "entity_run_credential_id_credential_id_fk";
--> statement-breakpoint
ALTER TABLE "eval_suite" DROP CONSTRAINT "eval_suite_credential_id_credential_id_fk";
--> statement-breakpoint
ALTER TABLE "schedule" DROP CONSTRAINT "schedule_credential_id_credential_id_fk";
--> statement-breakpoint
ALTER TABLE "entity_run" ADD CONSTRAINT "entity_run_credential_id_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."credential"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_suite" ADD CONSTRAINT "eval_suite_credential_id_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."credential"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_credential_id_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."credential"("id") ON DELETE set null ON UPDATE no action;