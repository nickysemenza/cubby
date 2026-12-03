LOCK TABLE "DataException" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
UPDATE "DataException"
SET reason = CASE reason
    WHEN 'unavailable' THEN 'research_no_public_source'
    ELSE 'research_not_identifiable'
  END
WHERE "check" IN ('product_brand', 'product_external_id', 'product_category', 'product_image',
                  'vendor_logo', 'vendor_website')
  AND reason IN ('unavailable', 'insufficient_detail');
