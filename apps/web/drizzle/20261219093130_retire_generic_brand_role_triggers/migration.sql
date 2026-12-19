-- cubby:contract Wave C2c: replace Purchase_reject_generic_seller, VendorAccount_reject_generic_seller, and ExternalSource_reject_generic_issuer triggers with declarative Vendor.isOrdinary + composite MATCH SIMPLE foreign keys; retain Vendor_protect_generic_brand for OLD/NEW/DELETE immutability.
ALTER TABLE "Vendor" ADD COLUMN IF NOT EXISTS "isOrdinary" boolean GENERATED ALWAYS AS ("systemKey" IS DISTINCT FROM 'generic-unbranded') STORED NOT NULL;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Vendor_id_isOrdinary_key') THEN
    ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_id_isOrdinary_key" UNIQUE ("id", "isOrdinary");
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN IF NOT EXISTS "vendorIsOrdinary" boolean NOT NULL DEFAULT true;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Purchase_vendorIsOrdinary_true_check') THEN
    ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_vendorIsOrdinary_true_check" CHECK ("vendorIsOrdinary");
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Purchase_ordinary_vendor_fk') THEN
    ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_ordinary_vendor_fk" FOREIGN KEY ("vendorId", "vendorIsOrdinary") REFERENCES "Vendor" ("id", "isOrdinary");
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD COLUMN IF NOT EXISTS "vendorIsOrdinary" boolean NOT NULL DEFAULT true;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VendorAccount_vendorIsOrdinary_true_check') THEN
    ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_vendorIsOrdinary_true_check" CHECK ("vendorIsOrdinary");
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VendorAccount_ordinary_vendor_fk') THEN
    ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_ordinary_vendor_fk" FOREIGN KEY ("vendorId", "vendorIsOrdinary") REFERENCES "Vendor" ("id", "isOrdinary");
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "ExternalSource" ADD COLUMN IF NOT EXISTS "vendorIsOrdinary" boolean NOT NULL DEFAULT true;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExternalSource_vendorIsOrdinary_true_check') THEN
    ALTER TABLE "ExternalSource" ADD CONSTRAINT "ExternalSource_vendorIsOrdinary_true_check" CHECK ("vendorIsOrdinary");
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExternalSource_ordinary_vendor_fk') THEN
    ALTER TABLE "ExternalSource" ADD CONSTRAINT "ExternalSource_ordinary_vendor_fk" FOREIGN KEY ("vendorId", "vendorIsOrdinary") REFERENCES "Vendor" ("id", "isOrdinary");
  END IF;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "Purchase_reject_generic_seller" ON "Purchase";--> statement-breakpoint
DROP TRIGGER IF EXISTS "VendorAccount_reject_generic_seller" ON "VendorAccount";--> statement-breakpoint
DROP TRIGGER IF EXISTS "ExternalSource_reject_generic_issuer" ON "ExternalSource";--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_guard_generic_brand() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."systemKey" IS NOT NULL AND (TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'isOrdinary') IS DISTINCT FROM (to_jsonb(OLD) - 'isOrdinary')) THEN
    RAISE EXCEPTION 'System Generic / Unbranded Brand cannot be changed, deleted or merged';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."systemKey" IS DISTINCT FROM OLD."systemKey" THEN
    RAISE EXCEPTION 'Vendor system designation cannot be changed';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
