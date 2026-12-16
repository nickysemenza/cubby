ALTER TABLE "Project" ADD COLUMN "costEstimateUpper" double precision;--> statement-breakpoint
ALTER TABLE "Project" ADD COLUMN "estimateMode" text DEFAULT 'included' NOT NULL;--> statement-breakpoint
ALTER TABLE "Project" ADD CONSTRAINT "Project_estimateMode_check" CHECK ("estimateMode" IN ('included', 'extra'));--> statement-breakpoint
ALTER TABLE "Project" ADD CONSTRAINT "Project_costEstimateUpper_check" CHECK ("costEstimateUpper" IS NULL OR ("costEstimate" IS NOT NULL AND "costEstimateUpper" >= "costEstimate"));