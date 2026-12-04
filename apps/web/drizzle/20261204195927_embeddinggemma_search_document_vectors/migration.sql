DROP TABLE "EntityEmbedding";--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "embeddingTextHash" text;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "embeddedTextHash" text;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "embeddedAt" timestamp;--> statement-breakpoint
CREATE INDEX "SearchDocument_embedding_pending_idx" ON "SearchDocument" ("updatedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND ("embeddedTextHash" IS NULL OR ("embeddingTextHash" IS NOT NULL AND "embeddedTextHash" <> "embeddingTextHash"));--> statement-breakpoint
CREATE INDEX "SearchDocument_vector_cleanup_idx" ON "SearchDocument" ("id") WHERE "deletedAt" IS NOT NULL AND "embeddedAt" IS NOT NULL;