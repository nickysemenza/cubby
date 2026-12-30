DROP INDEX "SearchDocument_title_active_idx";--> statement-breakpoint
DROP INDEX "SearchDocument_name_prefix_gin_idx";--> statement-breakpoint
DROP INDEX "SearchDocument_name_prefix_overflow_idx";--> statement-breakpoint
-- cubby:contract the release that added 20261230034248_search_tag_indexes stopped reading and writing it
ALTER TABLE "SearchDocument" DROP COLUMN "namePrefixVector";