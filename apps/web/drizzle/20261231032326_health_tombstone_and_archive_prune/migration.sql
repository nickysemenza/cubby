CREATE TABLE "HealthReadingTombstone" (
	"streamId" integer,
	"uuid" uuid,
	"activeMonthKey" text,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "HealthReadingTombstone_pkey" PRIMARY KEY("streamId","uuid")
);
--> statement-breakpoint
ALTER TABLE "HealthArchiveSegment" ADD COLUMN "supersededAt" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "HealthArchiveSegment_stream_month_live_uidx" ON "HealthArchiveSegment" ("streamId","monthKey") WHERE "supersededAt" IS NULL AND "erasedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "HealthReadingTombstone" ADD CONSTRAINT "HealthReadingTombstone_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id") ON DELETE CASCADE;