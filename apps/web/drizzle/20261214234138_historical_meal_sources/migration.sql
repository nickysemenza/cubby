CREATE TABLE "MealSourceReceipt" (
	"memberId" uuid,
	"source" text,
	"rowKey" text,
	"mealId" uuid NOT NULL,
	"foodId" uuid,
	"portionId" uuid,
	"provenance" jsonb NOT NULL,
	"sourceHash" text NOT NULL,
	"entryHash" text NOT NULL,
	CONSTRAINT "MealSourceReceipt_pkey" PRIMARY KEY("memberId","source","rowKey"),
	CONSTRAINT "MealSourceReceipt_one_target_check" CHECK (num_nonnulls("foodId", "portionId") = 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "MealSourceReceipt_foodId_key" ON "MealSourceReceipt" ("foodId") WHERE "foodId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "MealSourceReceipt_portionId_key" ON "MealSourceReceipt" ("portionId") WHERE "portionId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "MealSourceReceipt_mealId_idx" ON "MealSourceReceipt" ("mealId");