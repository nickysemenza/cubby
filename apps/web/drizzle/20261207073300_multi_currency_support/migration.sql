CREATE TABLE "ExchangeRate" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"rateDate" text NOT NULL,
	"baseCurrency" text NOT NULL,
	"quoteCurrency" text NOT NULL,
	"rate" double precision NOT NULL,
	"source" text NOT NULL,
	"fetchedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ExchangeRate_currency_check" CHECK ("baseCurrency" ~ '^[A-Z]{3}$' AND "quoteCurrency" ~ '^[A-Z]{3}$' AND "baseCurrency" <> "quoteCurrency"),
	CONSTRAINT "ExchangeRate_rate_check" CHECK ("rate" > 0 AND "rate" < 1000000)
);
--> statement-breakpoint
ALTER TABLE "Expense" ADD COLUMN "sourceCurrency" text;--> statement-breakpoint
ALTER TABLE "Expense" ADD COLUMN "sourceCostMinor" bigint;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN "sourceCurrency" text;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN "sourceStatedTotalMinor" bigint;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN "fxStatus" text;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN "fxRate" double precision;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN "fxRateDate" text;--> statement-breakpoint
CREATE UNIQUE INDEX "ExchangeRate_date_pair_key" ON "ExchangeRate" ("rateDate","baseCurrency","quoteCurrency");--> statement-breakpoint
CREATE INDEX "ExchangeRate_pair_date_idx" ON "ExchangeRate" ("baseCurrency","quoteCurrency","rateDate");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_sourceCurrency_check" CHECK ("sourceCurrency" IS NULL OR ("sourceCurrency" ~ '^[A-Z]{3}$' AND "sourceCurrency" <> 'USD'));--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_sourceCostMinor_check" CHECK ("sourceCostMinor" IS NULL OR ("sourceCurrency" IS NOT NULL AND abs("sourceCostMinor") <= 100000000000000));--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_sourceCurrency_check" CHECK ("sourceCurrency" IS NULL OR ("sourceCurrency" ~ '^[A-Z]{3}$' AND "sourceCurrency" <> 'USD'));--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_sourceStatedTotalMinor_check" CHECK ("sourceStatedTotalMinor" IS NULL OR ("sourceCurrency" IS NOT NULL AND abs("sourceStatedTotalMinor") <= 100000000000000));--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_fxStatus_check" CHECK ("fxStatus" IS NULL OR ("sourceCurrency" IS NOT NULL AND "fxStatus" IN ('estimated', 'settled', 'manual')));--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_fxRate_check" CHECK ("fxRate" IS NULL OR ("sourceCurrency" IS NOT NULL AND "fxRate" > 0 AND "fxRate" < 1000000));--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_fxRateDate_check" CHECK ("fxRateDate" IS NULL OR "sourceCurrency" IS NOT NULL);