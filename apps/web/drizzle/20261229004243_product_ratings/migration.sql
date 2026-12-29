CREATE TABLE "ProductExperience" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"productId" uuid NOT NULL,
	"previousProductId" uuid,
	"date" text,
	"placeId" uuid,
	"imageId" uuid,
	"idempotencyKey" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "ProductExperienceParticipant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"experienceId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"score" numeric(3,1),
	"note" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "ProductExperienceParticipant_score_check" CHECK ("score" IS NULL OR ("score" >= 1.0 AND "score" <= 10.0))
);
--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "attributes" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductCategory" ADD COLUMN "ratingProfile" text;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD COLUMN "productAId" uuid;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD COLUMN "productBId" uuid;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD COLUMN "experienceAIds" uuid[];--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD COLUMN "experienceBIds" uuid[];--> statement-breakpoint
DROP INDEX "Product_name_brandId_key";--> statement-breakpoint
CREATE UNIQUE INDEX "Product_name_brandId_key" ON "Product" ("name","brandId",md5(coalesce("size", '') || "attributes"::text)) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "RankingComparison_productAId_idx" ON "RankingComparison" ("productAId");--> statement-breakpoint
CREATE INDEX "RankingComparison_productBId_idx" ON "RankingComparison" ("productBId");--> statement-breakpoint
CREATE UNIQUE INDEX "ProductExperience_idempotencyKey_key" ON "ProductExperience" ("idempotencyKey");--> statement-breakpoint
CREATE INDEX "ProductExperience_productId_idx" ON "ProductExperience" ("productId");--> statement-breakpoint
CREATE INDEX "ProductExperience_previousProductId_idx" ON "ProductExperience" ("previousProductId");--> statement-breakpoint
CREATE INDEX "ProductExperience_placeId_idx" ON "ProductExperience" ("placeId");--> statement-breakpoint
CREATE INDEX "ProductExperience_imageId_idx" ON "ProductExperience" ("imageId");--> statement-breakpoint
CREATE UNIQUE INDEX "ProductExperienceParticipant_experienceId_ledgerPartyId_key" ON "ProductExperienceParticipant" ("experienceId","ledgerPartyId");--> statement-breakpoint
CREATE INDEX "ProductExperienceParticipant_ledgerPartyId_idx" ON "ProductExperienceParticipant" ("ledgerPartyId");--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_productAId_Product_id_fk" FOREIGN KEY ("productAId") REFERENCES "Product"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_productBId_Product_id_fk" FOREIGN KEY ("productBId") REFERENCES "Product"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ProductExperience" ADD CONSTRAINT "ProductExperience_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "ProductExperience" ADD CONSTRAINT "ProductExperience_previousProductId_Product_id_fk" FOREIGN KEY ("previousProductId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "ProductExperience" ADD CONSTRAINT "ProductExperience_placeId_Place_id_fk" FOREIGN KEY ("placeId") REFERENCES "Place"("id");--> statement-breakpoint
ALTER TABLE "ProductExperience" ADD CONSTRAINT "ProductExperience_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "ProductExperienceParticipant" ADD CONSTRAINT "ProductExperienceParticipant_experienceId_fk" FOREIGN KEY ("experienceId") REFERENCES "ProductExperience"("id");--> statement-breakpoint
ALTER TABLE "ProductExperienceParticipant" ADD CONSTRAINT "ProductExperienceParticipant_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "RankingComparison" DROP CONSTRAINT "RankingComparison_scope_check", ADD CONSTRAINT "RankingComparison_scope_check" CHECK ("scope" IN ('outing_sets:shows', 'recipes', 'products'));--> statement-breakpoint
ALTER TABLE "RankingComparison" DROP CONSTRAINT "RankingComparison_scope_targets_check", ADD CONSTRAINT "RankingComparison_scope_targets_check" CHECK ((("scope" = 'outing_sets:shows' AND "outingSetAId" IS NOT NULL AND "outingSetBId" IS NOT NULL AND "outingSetAId" <> "outingSetBId" AND "recipeAId" IS NULL AND "recipeBId" IS NULL AND "productAId" IS NULL AND "productBId" IS NULL AND "experienceAIds" IS NULL AND "experienceBIds" IS NULL) OR ("scope" = 'recipes' AND "recipeAId" IS NOT NULL AND "recipeBId" IS NOT NULL AND "recipeAId" <> "recipeBId" AND "outingSetAId" IS NULL AND "outingSetBId" IS NULL AND "productAId" IS NULL AND "productBId" IS NULL AND "experienceAIds" IS NULL AND "experienceBIds" IS NULL) OR ("scope" = 'products' AND "productAId" IS NOT NULL AND "productBId" IS NOT NULL AND "productAId" <> "productBId" AND "experienceAIds" IS NOT NULL AND cardinality("experienceAIds") > 0 AND "experienceBIds" IS NOT NULL AND cardinality("experienceBIds") > 0 AND "outingSetAId" IS NULL AND "outingSetBId" IS NULL AND "recipeAId" IS NULL AND "recipeBId" IS NULL)));