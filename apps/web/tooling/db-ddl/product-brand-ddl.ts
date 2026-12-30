/**
 * Generic is a protected Brand identity and cannot acquire seller or issuer roles.
 *
 * Seller/issuer role exclusion on Purchase, VendorAccount, and ExternalSource is
 * enforced declaratively via Vendor.isOrdinary + composite MATCH SIMPLE foreign
 * keys. Only Vendor_protect_generic_brand remains as a narrow trigger because
 * PostgreSQL CHECK constraints cannot inspect OLD vs NEW or forbid DELETE.
 */
export const productBrandDdl = () => `
ALTER TABLE "Vendor" ADD COLUMN IF NOT EXISTS "isOrdinary" boolean GENERATED ALWAYS AS ("systemKey" IS DISTINCT FROM 'generic-unbranded') STORED NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Vendor_id_isOrdinary_key' AND conrelid = '"Vendor"'::regclass) THEN
    ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_id_isOrdinary_key" UNIQUE ("id", "isOrdinary");
  END IF;
END $$;
ALTER TABLE "Purchase" ADD COLUMN IF NOT EXISTS "vendorIsOrdinary" boolean NOT NULL DEFAULT true;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Purchase_vendorIsOrdinary_true_check' AND conrelid = '"Purchase"'::regclass) THEN
    ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_vendorIsOrdinary_true_check" CHECK ("vendorIsOrdinary");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Purchase_ordinary_vendor_fk' AND conrelid = '"Purchase"'::regclass) THEN
    ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_ordinary_vendor_fk" FOREIGN KEY ("vendorId", "vendorIsOrdinary") REFERENCES "Vendor" ("id", "isOrdinary");
  END IF;
END $$;
ALTER TABLE "VendorAccount" ADD COLUMN IF NOT EXISTS "vendorIsOrdinary" boolean NOT NULL DEFAULT true;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VendorAccount_vendorIsOrdinary_true_check' AND conrelid = '"VendorAccount"'::regclass) THEN
    ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_vendorIsOrdinary_true_check" CHECK ("vendorIsOrdinary");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VendorAccount_ordinary_vendor_fk' AND conrelid = '"VendorAccount"'::regclass) THEN
    ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_ordinary_vendor_fk" FOREIGN KEY ("vendorId", "vendorIsOrdinary") REFERENCES "Vendor" ("id", "isOrdinary");
  END IF;
END $$;
ALTER TABLE "ExternalSource" ADD COLUMN IF NOT EXISTS "vendorIsOrdinary" boolean NOT NULL DEFAULT true;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExternalSource_vendorIsOrdinary_true_check' AND conrelid = '"ExternalSource"'::regclass) THEN
    ALTER TABLE "ExternalSource" ADD CONSTRAINT "ExternalSource_vendorIsOrdinary_true_check" CHECK ("vendorIsOrdinary");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExternalSource_ordinary_vendor_fk' AND conrelid = '"ExternalSource"'::regclass) THEN
    ALTER TABLE "ExternalSource" ADD CONSTRAINT "ExternalSource_ordinary_vendor_fk" FOREIGN KEY ("vendorId", "vendorIsOrdinary") REFERENCES "Vendor" ("id", "isOrdinary");
  END IF;
END $$;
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
CREATE TRIGGER "Vendor_protect_generic_brand" BEFORE UPDATE OR DELETE ON "Vendor"
FOR EACH ROW EXECUTE FUNCTION cubby_guard_generic_brand();
`;
