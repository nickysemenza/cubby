ALTER TABLE "Purchase" ADD COLUMN "pointsAccountId" uuid;--> statement-breakpoint
ALTER TABLE "Purchase" ADD COLUMN "pointsUsed" bigint;--> statement-breakpoint
CREATE INDEX "Purchase_pointsAccountId_idx" ON "Purchase" ("pointsAccountId");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_pointsAccountId_FinancialAccount_id_fk" FOREIGN KEY ("pointsAccountId") REFERENCES "FinancialAccount"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_points_check" CHECK (("pointsAccountId" IS NULL) = ("pointsUsed" IS NULL) AND ("pointsUsed" IS NULL OR "pointsUsed" > 0));