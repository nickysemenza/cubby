-- cubby:contract Wave C2b-2: backfill SearchDocument.namePrefixVector after C2b-1 writer rollout (0e59fcfb15), swap expression indexes to column-backed indexes, and retire search_name_prefixes(text[]).
UPDATE "SearchDocument" sd
SET "namePrefixVector" = computed.vec
FROM (
  SELECT
    d.id,
    (
      WITH prefixes AS MATERIALIZED (
        SELECT DISTINCT left(lower(value), 200) AS value
        FROM unnest(d.aliases || d.keywords) AS n(value)
        WHERE value IS NOT NULL AND value <> ''
        LIMIT 1025
      )
      SELECT CASE WHEN count(*) > 1024 THEN NULL
        ELSE array_to_tsvector(coalesce(array_agg(value), ARRAY[]::text[])) END
      FROM prefixes
    ) AS vec
  FROM "SearchDocument" d
  WHERE d."namePrefixVector" IS NULL
) computed
WHERE sd.id = computed.id
  AND computed.vec IS NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS "SearchDocument_name_prefix_gin_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "SearchDocument_name_prefix_overflow_idx";--> statement-breakpoint
CREATE INDEX "SearchDocument_name_prefix_gin_idx" ON "SearchDocument" USING gin ("namePrefixVector") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "SearchDocument_name_prefix_overflow_idx" ON "SearchDocument" ("id") WHERE "deletedAt" IS NULL AND "namePrefixVector" IS NULL;--> statement-breakpoint
DROP FUNCTION IF EXISTS "public"."search_name_prefixes"(text[]);
