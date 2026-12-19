DROP TRIGGER IF EXISTS "RunOperation_sync_target" ON "RunOperation";--> statement-breakpoint
DROP FUNCTION IF EXISTS run_operation_sync_target();--> statement-breakpoint
-- cubby:contract replace trigger-maintained RunOperation target columns with identical GENERATED ALWAYS AS (...) STORED columns (C1a writer precursor already deployed)
ALTER TABLE "RunOperation"
  DROP COLUMN "targetEntityId",
  DROP COLUMN "targetEntityKind",
  DROP COLUMN "hasMailOutcome",
  ADD COLUMN "targetEntityId" uuid GENERATED ALWAYS AS (CASE WHEN "result" IS NOT NULL AND jsonb_typeof("result") = 'object' AND ("result" #>> '{target,entityId}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ("result" #>> '{target,entityId}')::uuid ELSE NULL END) STORED,
  ADD COLUMN "targetEntityKind" text GENERATED ALWAYS AS (CASE WHEN "result" IS NOT NULL AND jsonb_typeof("result") = 'object' THEN NULLIF("result" #>> '{target,entityKind}', '') ELSE NULL END) STORED,
  ADD COLUMN "hasMailOutcome" boolean GENERATED ALWAYS AS (CASE WHEN "result" IS NOT NULL AND jsonb_typeof("result") = 'object' THEN ("result" ? 'mailOutcome') AND jsonb_typeof("result" -> 'mailOutcome') <> 'null' ELSE false END) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX "RunOperation_mail_outcome_target_idx" ON "RunOperation" ("targetEntityId","completedAt" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'target_outcome' AND "hasMailOutcome" = true AND "targetEntityId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "RunOperation_mail_purchaser_outcome_idx" ON "RunOperation" ("targetEntityId") WHERE "kind" = 'target_outcome' AND "targetEntityId" IS NOT NULL AND ("result" #> '{mailOutcome,purchaserGroup}' IS NOT NULL OR "result" #>> '{mailOutcome,judgment,question}' = 'purchaser');--> statement-breakpoint
CREATE INDEX "RunOperation_completed_target_typed_idx" ON "RunOperation" ("targetEntityKind","targetEntityId","runId","completedAt" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'target_outcome' AND "state" = 'completed' AND "targetEntityId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "RunOperation_mail_outcome_id_key" ON "RunOperation" (("result" #>> '{mailOutcome,id}')) WHERE "kind" = 'target_outcome' AND "hasMailOutcome" = true;--> statement-breakpoint
DROP TRIGGER IF EXISTS "Email_tracking_ref_sync" ON "Email";--> statement-breakpoint
DROP FUNCTION IF EXISTS email_tracking_ref_sync();--> statement-breakpoint
DROP TRIGGER IF EXISTS "EmailCandidateObservation_preview_state_sync" ON "EmailCandidateObservation";--> statement-breakpoint
DROP FUNCTION IF EXISTS email_preview_state_sync();--> statement-breakpoint
DROP FUNCTION IF EXISTS name_match_keys(text[]);
