CREATE SEQUENCE "public"."SearchDocument_catalogRevision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "CatalogDeltaState" (
	"id" text PRIMARY KEY DEFAULT 'default',
	"minRetainedRevision" bigint DEFAULT 0 NOT NULL,
	"epochId" uuid DEFAULT gen_random_uuid() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "CatalogDeltaState" ("id", "minRetainedRevision")
VALUES ('default', 0)
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "catalogRevision" bigint;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "catalogXid" xid8;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SearchDocument_catalog_revision_idx" ON "SearchDocument" ("catalogRevision") WHERE "catalogRevision" IS NOT NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SearchDocument_catalog_xid_revision_idx" ON "SearchDocument" ("catalogXid","catalogRevision") WHERE "catalogXid" IS NOT NULL AND "catalogRevision" IS NOT NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SearchDocument_catalog_uninitialized_idx" ON "SearchDocument" ("updatedAt","id") WHERE ("catalogRevision" IS NULL OR "catalogXid" IS NULL) AND "entityKind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'project', 'task', 'vendor', 'plant', 'planting', 'gardenEntry', 'meal');--> statement-breakpoint
CREATE OR REPLACE FUNCTION search_document_stamp_catalog_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT'
    OR OLD."catalogRevision" IS NULL
    OR OLD."catalogXid" IS NULL
    OR NEW."catalogRevision" IS NULL
    OR NEW."catalogXid" IS NULL
    OR NEW."entityKind" IS DISTINCT FROM OLD."entityKind"
    OR NEW."entityId" IS DISTINCT FROM OLD."entityId"
    OR NEW.title IS DISTINCT FROM OLD.title
    OR NEW.subtitle IS DISTINCT FROM OLD.subtitle
    OR NEW."typeHint" IS DISTINCT FROM OLD."typeHint"
    OR NEW.aliases IS DISTINCT FROM OLD.aliases
    OR NEW.keywords IS DISTINCT FROM OLD.keywords
    OR NEW.body IS DISTINCT FROM OLD.body
    OR NEW."imageText" IS DISTINCT FROM OLD."imageText"
    OR NEW.emoji IS DISTINCT FROM OLD.emoji
    OR NEW."coverImageKey" IS DISTINCT FROM OLD."coverImageKey"
    OR NEW.facts IS DISTINCT FROM OLD.facts
    OR NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt"
  THEN
    NEW."catalogRevision" := nextval('"SearchDocument_catalogRevision_seq"');
    NEW."catalogXid" := pg_current_xact_id();
  ELSE
    NEW."catalogRevision" := OLD."catalogRevision";
    NEW."catalogXid" := OLD."catalogXid";
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "SearchDocument_stamp_catalog_revision_trigger" ON "SearchDocument";--> statement-breakpoint
CREATE TRIGGER "SearchDocument_stamp_catalog_revision_trigger"
BEFORE INSERT OR UPDATE ON "SearchDocument"
FOR EACH ROW
EXECUTE FUNCTION search_document_stamp_catalog_revision();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION entity_stamp_catalog_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'project', 'task', 'vendor', 'plant', 'planting', 'gardenEntry', 'meal')
    AND (
      NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt"
      OR NEW."mergedIntoId" IS DISTINCT FROM OLD."mergedIntoId"
      OR NEW.shortcode IS DISTINCT FROM OLD.shortcode
    )
  THEN
    UPDATE "SearchDocument"
    SET "catalogRevision" = NULL
    WHERE "entityId" = NEW.id
      AND "entityKind" = NEW.kind
      AND "deletedAt" IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Entity_stamp_catalog_revision_trigger" ON "Entity";--> statement-breakpoint
CREATE TRIGGER "Entity_stamp_catalog_revision_trigger"
AFTER UPDATE ON "Entity"
FOR EACH ROW
WHEN (
  NEW.kind IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'project', 'task', 'vendor', 'plant', 'planting', 'gardenEntry', 'meal')
  AND (
    NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt"
    OR NEW."mergedIntoId" IS DISTINCT FROM OLD."mergedIntoId"
    OR NEW.shortcode IS DISTINCT FROM OLD.shortcode
  )
)
EXECUTE FUNCTION entity_stamp_catalog_revision();
