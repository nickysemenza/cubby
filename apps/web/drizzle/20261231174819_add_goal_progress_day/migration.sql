CREATE TABLE "GoalProgressDay" (
	"goalId" text,
	"day" date,
	"done" integer NOT NULL,
	"total" integer NOT NULL,
	"recordedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "GoalProgressDay_pkey" PRIMARY KEY("goalId","day")
);
--> statement-breakpoint
CREATE INDEX "GoalProgressDay_day_idx" ON "GoalProgressDay" ("day");