ALTER TABLE "LedgerParty" ADD COLUMN "activeFrom" date;--> statement-breakpoint
ALTER TABLE "LedgerParty" ADD CONSTRAINT "LedgerParty_active_from_household_check" CHECK ("activeFrom" IS NULL OR "kind" = 'household');

