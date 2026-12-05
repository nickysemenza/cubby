ALTER TABLE "SearchDocument" ADD COLUMN "groupProductId" uuid;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "groupRole" text;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "emoji" text;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "coverImageKey" text;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "facts" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "fieldFacts" jsonb;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "placementSummary" jsonb;--> statement-breakpoint
CREATE INDEX "SearchDocument_group_product_idx" ON "SearchDocument" ("groupProductId") WHERE "deletedAt" IS NULL AND "groupProductId" IS NOT NULL;