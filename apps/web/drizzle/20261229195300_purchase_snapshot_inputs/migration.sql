CREATE OR REPLACE TRIGGER "Decision_derived_capture_insert" AFTER INSERT ON "Decision" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"subject","value.emailId","value.eventId","value.originalId","value.purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_derived_capture_update" AFTER UPDATE ON "Decision" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"subject","value.emailId","value.eventId","value.originalId","value.purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_derived_capture_delete" AFTER DELETE ON "Decision" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"subject","value.emailId","value.eventId","value.originalId","value.purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "LedgerSourceClaim_derived_capture_insert" AFTER INSERT ON "LedgerSourceClaim" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","expenseId","normalizedEvidence"}', '{}', '{"expenseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "LedgerSourceClaim_derived_capture_update" AFTER UPDATE ON "LedgerSourceClaim" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","expenseId","normalizedEvidence"}', '{}', '{"expenseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "LedgerSourceClaim_derived_capture_delete" AFTER DELETE ON "LedgerSourceClaim" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","expenseId","normalizedEvidence"}', '{}', '{"expenseId"}');--> statement-breakpoint

-- Former links may be gone, so refresh all live purchases. This also requeues
-- hasEmail repairs that an older drain could clear under a reused version.
-- Serialize with other sweep writers so the version tracks commit order.
SELECT pg_advisory_xact_lock(hashtext('cubby:derived-sweep:purchase.readSnapshot'));--> statement-breakpoint
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
SELECT 'sweep:purchase.readSnapshot', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp()
WHERE EXISTS (SELECT 1 FROM "Purchase" WHERE "deletedAt" IS NULL)
ON CONFLICT (compute, "entityId") DO UPDATE SET
  op = EXCLUDED.op,
  version = DEFAULT,
  "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt");
