UPDATE "Product"
SET "packageForm" = CASE "packageForm"
  WHEN 'tin' THEN 'can'
  WHEN 'jug' THEN 'bottle'
  WHEN 'packet' THEN 'bag'
  WHEN 'sleeve' THEN 'bag'
  WHEN 'tray' THEN 'box'
  ELSE NULL
END
WHERE "packageForm" IS NOT NULL
  AND "packageForm" NOT IN ('can', 'bottle', 'jar', 'bag', 'box', 'carton', 'pouch', 'tub', 'tube', 'pack', 'roll', 'container');--> statement-breakpoint
UPDATE "DataException"
SET "reason" = CASE "reason"
  WHEN 'history_expired' THEN 'unavailable'
  WHEN 'insufficient_detail' THEN 'unavailable'
  WHEN 'expected_mismatch' THEN 'confirmed'
  WHEN 'confirmed_shared_use' THEN 'confirmed'
  WHEN 'confirmed_tender' THEN 'confirmed'
  WHEN 'research_no_public_source' THEN 'research_unresolvable'
  WHEN 'research_not_identifiable' THEN 'research_unresolvable'
  ELSE 'unavailable'
END
WHERE "reason" NOT IN ('unavailable', 'not_issued', 'not_applicable', 'confirmed', 'research_unresolvable', 'research_duplicate_pending', 'research_duplicate_distinct');--> statement-breakpoint
UPDATE "Decision"
SET "value" = jsonb_set("value", '{status}', '"superseded"'::jsonb)
WHERE "field" = 'importReview'
  AND "value"->>'status' = 'resolved';--> statement-breakpoint
ALTER TABLE "DataException" ADD CONSTRAINT "DataException_reason_check" CHECK ("reason" IN ('unavailable', 'not_issued', 'not_applicable', 'confirmed', 'research_unresolvable', 'research_duplicate_pending', 'research_duplicate_distinct'));--> statement-breakpoint
ALTER TABLE "Product" DROP CONSTRAINT "Product_packageForm_check", ADD CONSTRAINT "Product_packageForm_check" CHECK ("packageForm" IS NULL OR "packageForm" IN ('can', 'bottle', 'jar', 'bag', 'box', 'carton', 'pouch', 'tub', 'tube', 'pack', 'roll', 'container'));
