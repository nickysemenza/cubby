-- Retire Notion: convert any Notion recipes to Other (disambiguating live
-- name collisions before tightening Recipe_name_key), remove Notion / page
-- external identifiers and the notion ExternalSource row, and narrow the
-- Recipe and EntityExternalId constraints to match the updated schema.
LOCK TABLE "ExternalSource" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
DROP INDEX "Recipe_name_key";--> statement-breakpoint
DO $$
DECLARE
  rec RECORD;
  candidate text;
  suffix int;
BEGIN
  FOR rec IN
    SELECT r."id", r."name", r."shortcode"
    FROM "Recipe" r
    WHERE r."deletedAt" IS NULL
      AND r."sourceType" = 'Notion'
    ORDER BY r."createdAt", r."id"
  LOOP
    IF EXISTS (
      SELECT 1 FROM "Recipe" other
      WHERE other."deletedAt" IS NULL
        AND other."id" <> rec."id"
        AND other."sourceType" IS DISTINCT FROM 'Book'
        AND other."sourceType" IS DISTINCT FROM 'Notion'
        AND other."name" = rec."name"
    ) THEN
      candidate := rec."name" || ' (' || rec."shortcode" || ')';
      suffix := 2;
      WHILE EXISTS (
        SELECT 1 FROM "Recipe" other
        WHERE other."deletedAt" IS NULL
          AND other."id" <> rec."id"
          AND other."name" = candidate
      ) LOOP
        candidate := rec."name" || ' (' || rec."shortcode" || ' #' || suffix || ')';
        suffix := suffix + 1;
      END LOOP;
      UPDATE "Recipe"
      SET "name" = candidate, "sourceType" = 'Other'
      WHERE "id" = rec."id";
    ELSE
      UPDATE "Recipe"
      SET "sourceType" = 'Other'
      WHERE "id" = rec."id";
    END IF;
  END LOOP;

  UPDATE "Recipe"
  SET "sourceType" = 'Other'
  WHERE "sourceType" = 'Notion';
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "Recipe_name_key" ON "Recipe" ("name") WHERE "deletedAt" IS NULL AND "sourceType" IS DISTINCT FROM 'Book';--> statement-breakpoint
ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_sourceType_check", ADD CONSTRAINT "Recipe_sourceType_check" CHECK ("sourceType" IS NULL OR "sourceType" IN ('Book', 'Website', 'Other'));--> statement-breakpoint
DELETE FROM "EntityExternalId" WHERE "kind" = 'page';--> statement-breakpoint
DELETE FROM "ExternalSource" s
WHERE s."slug" = 'notion'
  AND NOT EXISTS (SELECT 1 FROM "EntityExternalId" e WHERE e."source" = s."slug")
  AND NOT EXISTS (SELECT 1 FROM "LedgerSourceClaim" c WHERE c."source" = s."slug");--> statement-breakpoint
ALTER TABLE "EntityExternalId" DROP CONSTRAINT "EntityExternalId_kind_check", ADD CONSTRAINT "EntityExternalId_kind_check" CHECK (("entityKind", "kind") IN (('product', 'asin'), ('product', 'retailer_sku'), ('product', 'internet_number'), ('product', 'item_number'), ('product', 'catalog_number'), ('product', 'manufacturer_part'), ('product', 'gtin_14'), ('project', 'folder')));--> statement-breakpoint
ALTER TABLE "EntityExternalId" DROP CONSTRAINT "EntityExternalId_primary_check", ADD CONSTRAINT "EntityExternalId_primary_check" CHECK (CASE WHEN "kind" IN ('asin', 'retailer_sku', 'internet_number', 'item_number', 'catalog_number', 'manufacturer_part', 'gtin_14', 'folder') THEN "isPrimary" IS NOT NULL ELSE "isPrimary" IS NULL END);
