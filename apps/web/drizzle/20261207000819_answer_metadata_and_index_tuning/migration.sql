-- cubby:outside-transaction
DROP INDEX IF EXISTS "ManualEntry_financial_transaction_merchant_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "EmailCandidateObservation_email_idx";--> statement-breakpoint
ALTER TABLE "Answer" ADD COLUMN IF NOT EXISTS "field" text;--> statement-breakpoint
ALTER TABLE "Answer" ADD COLUMN IF NOT EXISTS "revision" jsonb;--> statement-breakpoint
ALTER TABLE "Answer" ADD COLUMN IF NOT EXISTS "recordKey" text;--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "ManualEntry_financial_transaction_coarse_merchant_idx" ON "ManualEntry" (regexp_replace(translate(("payload"->>'merchant'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZK', 'abcdefghijklmnopqrstuvwxyzk'), '[^abcdefghijklmnopqrstuvwxyz0123456789]', '', 'g')) WHERE "entity" = 'financialTransaction' AND ("payload"->>'merchant') IS NOT NULL;
