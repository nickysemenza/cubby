-- Wave C2f-2: Retire the three TransactionImportRecord membership capture
-- triggers and derived_membership_* functions now that Wave C2f-1
-- (transaction-import-record-writer.ts behind an AST write-boundary guard)
-- is deployed live.
DROP TRIGGER IF EXISTS "TransactionImportRecord_derived_capture_insert" ON "TransactionImportRecord";
DROP TRIGGER IF EXISTS "TransactionImportRecord_derived_capture_update" ON "TransactionImportRecord";
DROP TRIGGER IF EXISTS "TransactionImportRecord_derived_capture_delete" ON "TransactionImportRecord";

DROP FUNCTION IF EXISTS derived_membership_insert();
DROP FUNCTION IF EXISTS derived_membership_update();
DROP FUNCTION IF EXISTS derived_membership_delete();
