CREATE INDEX "Email_party_thread_live_idx" ON "Email" ("ledgerPartyId","threadId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_retirable_coordinator_updatedAt_idx" ON "Run" ("updatedAt","id") WHERE "agentSessionId" IS NOT NULL AND "retiredAt" IS NULL AND "purpose" <> 'agent_work' AND "status" IN ('completed', 'failed', 'cancelled', 'dispatch_failed');--> statement-breakpoint
CREATE INDEX "Answer_clearable_raw_createdAt_idx" ON "Answer" ("createdAt") WHERE "raw" IS NOT NULL AND "feature" NOT IN ('image.cloud', 'image.device', 'image.process', 'image.process.lift');--> statement-breakpoint
CREATE INDEX "Decision_link_original_value_idx" ON "Decision" (("value" ->> 'originalId')) WHERE "channel" = 'assignment' AND "field" LIKE 'link:%' AND "subject" LIKE 'email:%';--> statement-breakpoint
-- A deleted link must still reach the Email whose original it named.
CREATE OR REPLACE TRIGGER "Decision_derived_capture_insert" AFTER INSERT ON "Decision" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.originalId","value.purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_derived_capture_update" AFTER UPDATE ON "Decision" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.originalId","value.purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_derived_capture_delete" AFTER DELETE ON "Decision" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.originalId","value.purchaseId"}');--> statement-breakpoint
DROP TRIGGER IF EXISTS "EmailClassificationObservation_derived_capture_insert" ON "EmailClassificationObservation";--> statement-breakpoint
DROP TRIGGER IF EXISTS "EmailClassificationObservation_derived_capture_update" ON "EmailClassificationObservation";--> statement-breakpoint
DROP TRIGGER IF EXISTS "EmailClassificationObservation_derived_capture_delete" ON "EmailClassificationObservation";
