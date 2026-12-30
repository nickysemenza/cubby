LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS archive;--> statement-breakpoint
CREATE TABLE archive."ProductRetiredPrice" (
	"id" uuid NOT NULL,
	"shortcode" text NOT NULL,
	"price" real NOT NULL,
	"archivedAt" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
INSERT INTO archive."ProductRetiredPrice" ("id", "shortcode", "price", "archivedAt")
SELECT "id", "shortcode", "price", now()
FROM "Product"
WHERE "price" IS NOT NULL;--> statement-breakpoint
DO $$
DECLARE
	live_count bigint;
	source_count bigint;
	copied_count bigint;
BEGIN
	SELECT count(*) INTO live_count FROM "Product" WHERE "deletedAt" IS NULL AND "price" IS NOT NULL;
	IF live_count > 0 THEN
		RAISE EXCEPTION 'Refusing to drop Product.price: % live Product row(s) still have a non-null price', live_count;
	END IF;
	SELECT count(*) INTO source_count FROM "Product" WHERE "price" IS NOT NULL;
	SELECT count(*) INTO copied_count FROM archive."ProductRetiredPrice";
	IF copied_count <> source_count THEN
		RAISE EXCEPTION 'Refusing to drop Product.price: archived % row(s), expected %', copied_count, source_count;
	END IF;
END $$;--> statement-breakpoint
-- cubby:contract no release since 034756c7b2 uses the value, but its Worker still selects the column; Product reads may fail until the new Worker serves, and no field sweep may be running at merge
ALTER TABLE "Product" DROP COLUMN "price";
