-- Nonempty legacy cursors can name orders seen by the retired browser importer.
LOCK TABLE "VendorAccount" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "RunOperation" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS archive;--> statement-breakpoint
CREATE TABLE archive."VendorAccountOrderCursor" AS
SELECT id, cursor FROM "VendorAccount"
WHERE cursor <> '{"newestOrderAt":null,"orderIdsOnNewestDate":[],"backfillBeforeOrderAt":null,"earliestAvailableOrderAt":null}'::jsonb;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT id, cursor FROM "VendorAccount"
    WHERE cursor <> '{"newestOrderAt":null,"orderIdsOnNewestDate":[],"backfillBeforeOrderAt":null,"earliestAvailableOrderAt":null}'::jsonb
    EXCEPT SELECT id, cursor FROM archive."VendorAccountOrderCursor"
  ) THEN RAISE EXCEPTION 'Missing retired VendorAccount cursor'; END IF;
END $$;--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD COLUMN "orderScopeKey" text;--> statement-breakpoint
ALTER TABLE "VendorAccount" DROP COLUMN "cursor";--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ALTER COLUMN "sourceKind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "EntityExternalId" DROP CONSTRAINT "EntityExternalId_kind_check", ADD CONSTRAINT "EntityExternalId_kind_check" CHECK (("entityKind", "kind") IN (('product', 'asin'), ('product', 'retailer_sku'), ('product', 'internet_number'), ('product', 'item_number'), ('product', 'catalog_number'), ('product', 'manufacturer_part'), ('product', 'gtin_14'), ('purchase', 'platform_order_id'), ('purchase', 'order_status_token'), ('purchase', 'invoice_number'), ('vendor', 'platform_shop_id'), ('project', 'folder')));
--> statement-breakpoint
-- Recoverable attempts and cached claims must replay the same writer IDs.
UPDATE "RunOperation"
SET result = jsonb_set(result, '{proposal}', ((result->'proposal') - 'mail') ||
  jsonb_build_object('source', (result#>'{proposal,mail}') || '{"kind":"mail"}'::jsonb))
WHERE kind = 'mail_extraction_attempt' AND jsonb_typeof(result#>'{proposal,mail}') = 'object';
--> statement-breakpoint
UPDATE "RunOperation"
SET result = jsonb_set(result, '{recovery,arguments}', ((result#>'{recovery,arguments}') - 'mail') ||
  jsonb_build_object('source', (result#>'{recovery,arguments,mail}') || '{"kind":"mail"}'::jsonb))
WHERE kind = 'claim_next_work' AND result#>>'{recovery,tool}' = 'import_extracted_order'
  AND jsonb_typeof(result#>'{recovery,arguments,mail}') = 'object';
