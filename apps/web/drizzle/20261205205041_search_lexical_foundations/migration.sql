ALTER TABLE "SearchDocument" ADD COLUMN "imageText" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "SearchDocument" DROP COLUMN "semanticText";--> statement-breakpoint
DROP INDEX "SearchDocument_normalized_gist_idx";--> statement-breakpoint
CREATE INDEX "SearchDocument_normalized_gist_idx" ON "SearchDocument" USING gist ("normalizedText" gist_trgm_ops) WHERE "deletedAt" IS NULL AND "entityKind" NOT IN ('sourceTransactionRecord', 'financialTransaction', 'expense', 'transactionImport', 'shipment');