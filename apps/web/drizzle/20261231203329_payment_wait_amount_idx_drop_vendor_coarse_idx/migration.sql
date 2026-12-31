DROP INDEX "Vendor_coarse_name_live_idx";--> statement-breakpoint
CREATE INDEX "FinancialTransaction_amountMinor_live_idx" ON "FinancialTransaction" ("amountMinor") WHERE "deletedAt" IS NULL;