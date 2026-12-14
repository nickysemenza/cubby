ALTER TABLE "HealthCoverage" ADD COLUMN "count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "HealthSample" ADD COLUMN "label" text;