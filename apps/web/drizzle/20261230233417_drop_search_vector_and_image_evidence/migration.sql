-- cubby:contract dead table with zero active readers or writers; retired alongside its schema definition under the non-graceful deployment default
DROP TABLE IF EXISTS "ImageEvidence";--> statement-breakpoint
DROP INDEX IF EXISTS "SearchDocument_vector_gin_idx";--> statement-breakpoint
ALTER TABLE "SearchDocument" ALTER COLUMN "searchVector" DROP NOT NULL;
