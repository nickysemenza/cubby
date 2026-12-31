ALTER TABLE "Meal" ADD COLUMN "placeId" uuid;--> statement-breakpoint
ALTER TABLE "Meal" ADD COLUMN "sourceTransactionRecordId" uuid;--> statement-breakpoint
ALTER TABLE "Meal" ADD CONSTRAINT "Meal_placeId_Place_id_fk" FOREIGN KEY ("placeId") REFERENCES "Place"("id");--> statement-breakpoint
ALTER TABLE "Meal" ADD CONSTRAINT "Meal_sourceTransactionRecordId_SourceTransactionRecord_id_fk" FOREIGN KEY ("sourceTransactionRecordId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Meal_placeId_idx" ON "Meal" ("placeId") WHERE "placeId" IS NOT NULL;--> statement-breakpoint
-- cubby:post-tx-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Meal_sourceTransactionRecordId_idx" ON "Meal" ("sourceTransactionRecordId") WHERE "sourceTransactionRecordId" IS NOT NULL;
