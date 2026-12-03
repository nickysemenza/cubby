-- Drop all 24 surviving archive.* preimage and retired-table copies with
-- explicit owner approval. No live code, views, foreign keys, or skills read
-- them. Drop the archive schema afterward when no objects remain in it.
DROP TABLE IF EXISTS archive."AcceptedHistoryDrift";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."AcceptedHistoryPass";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."AuditLog_authority_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."ConnectionCandidateEvidence";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EmailLinkDecision_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EmailLinkSuggestion_reviewed";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EmailPurchaseDecision";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EntityExternalId_financial_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."Expense_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."FinancialTransactionAllocation_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."FinancialTransaction_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."LedgerSourceClaim_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."LedgerTransfer_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."MailSuggestion_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."PurchasePaymentEvidence_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."Purchase_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."RunFinding";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."RunStep_occurrence_cursor_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."SourceOccurrence_convergence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."SourceTransactionRecord_convergence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."SourceTransactionRecord_occurrence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."Suggestion_image_description";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."TransactionImportRecord_occurrence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."VendorOrderRekey";
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'archive')
     AND NOT EXISTS (
       SELECT 1 FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'archive'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'archive'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'archive'
     )
  THEN
    DROP SCHEMA archive;
  END IF;
END $$;
