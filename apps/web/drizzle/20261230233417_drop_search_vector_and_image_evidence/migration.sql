-- cubby:contract dead table with zero active readers or writers; retired alongside its schema definition under the non-graceful deployment default
DROP TABLE "ImageEvidence";--> statement-breakpoint
DROP INDEX "SearchDocument_vector_gin_idx";--> statement-breakpoint
-- cubby:contract last 3 readers migrated to nameTags/noteTags and writer updated in this release under the non-graceful deployment default
ALTER TABLE "SearchDocument" DROP COLUMN "searchVector";