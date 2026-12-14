ALTER TABLE "MealFoodEntry" ADD COLUMN "intakeIntent" text;--> statement-breakpoint
ALTER TABLE "MealFoodEntry" ADD COLUMN "intakeUpdatedAt" timestamp;--> statement-breakpoint
ALTER TABLE "MealRecipePortion" ADD COLUMN "intakeIntent" text;--> statement-breakpoint
ALTER TABLE "MealRecipePortion" ADD COLUMN "intakeUpdatedAt" timestamp;--> statement-breakpoint
ALTER TABLE "MealFoodEntry" ADD CONSTRAINT "MealFoodEntry_intakeIntent_check" CHECK ("intakeIntent" IS NULL OR "intakeIntent" IN ('logged', 'planned', 'skipped'));--> statement-breakpoint
ALTER TABLE "MealRecipePortion" ADD CONSTRAINT "MealRecipePortion_intakeIntent_check" CHECK ("intakeIntent" IS NULL OR "intakeIntent" IN ('logged', 'planned', 'skipped'));