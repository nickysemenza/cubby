ALTER TABLE "FinancialTransaction" ADD COLUMN "proofTier" text DEFAULT 'proven' NOT NULL;--> statement-breakpoint
ALTER TABLE "NeedsYouQuestion" ADD COLUMN "urgency" text DEFAULT 'missing_fact' NOT NULL;--> statement-breakpoint
CREATE INDEX "FinancialTransaction_proofTier_idx" ON "FinancialTransaction" ("proofTier");--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_urgency_idx" ON "NeedsYouQuestion" ("urgency","createdAt") WHERE "status" = 'open';--> statement-breakpoint
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_proofTier_check" CHECK ("proofTier" IN ('member_pinned', 'proven', 'inferred', 'assumed'));--> statement-breakpoint
ALTER TABLE "NeedsYouQuestion" ADD CONSTRAINT "NeedsYouQuestion_urgency_check" CHECK ("urgency" IN ('alert', 'missing_fact'));--> statement-breakpoint
ALTER TABLE "NeedsYouQuestion" DROP CONSTRAINT "NeedsYouQuestion_kind_check", ADD CONSTRAINT "NeedsYouQuestion_kind_check" CHECK ("kind" IN ('unmapped_account', 'duplicate_or_conflict', 'ambiguous_purchaser', 'triage_decision', 'world_anomaly'));