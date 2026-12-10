ALTER TABLE "Vendor" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'business' NOT NULL;--> statement-breakpoint
ALTER TABLE "Vendor" DROP CONSTRAINT IF EXISTS "Vendor_kind_check", ADD CONSTRAINT "Vendor_kind_check" CHECK ("kind" IN ('business', 'individual'));
