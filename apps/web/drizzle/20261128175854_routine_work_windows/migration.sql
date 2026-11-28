ALTER TABLE "KernelWake" ADD COLUMN "routineAt" timestamp(3);--> statement-breakpoint
ALTER TABLE "ScopeDirty" ADD COLUMN "routine" boolean DEFAULT false NOT NULL;