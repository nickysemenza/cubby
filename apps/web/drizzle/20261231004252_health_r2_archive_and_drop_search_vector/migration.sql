CREATE TABLE "HealthArchiveDeletion" (
	"objectKey" text PRIMARY KEY,
	"memberId" uuid NOT NULL,
	"enqueuedAt" timestamp DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lastError" text
);
--> statement-breakpoint
CREATE TABLE "HealthArchiveSegment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"streamId" integer NOT NULL,
	"monthKey" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"objectKey" text NOT NULL UNIQUE,
	"byteSize" integer NOT NULL,
	"sampleCount" integer NOT NULL,
	"minStart" timestamp NOT NULL,
	"maxStart" timestamp NOT NULL,
	"minEnd" timestamp NOT NULL,
	"maxEnd" timestamp NOT NULL,
	"sha256" text NOT NULL,
	"archivedAt" timestamp DEFAULT now() NOT NULL,
	"erasedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "HealthReadingLocator" (
	"streamId" integer,
	"uuid" uuid,
	"segmentId" uuid,
	"start" timestamp,
	"end" timestamp,
	"deleted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "HealthReadingLocator_pkey" PRIMARY KEY("streamId","uuid")
);
--> statement-breakpoint
ALTER TABLE "HealthCoverage" ADD COLUMN "earliest" timestamp;--> statement-breakpoint
ALTER TABLE "HealthCoverage" ADD COLUMN "latest" timestamp;--> statement-breakpoint
ALTER TABLE "HealthStream" ADD COLUMN "rollupVersion" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- cubby:contract Wave 3 stopped reading and writing searchVector and deployed live
ALTER TABLE "SearchDocument" DROP COLUMN IF EXISTS "searchVector";--> statement-breakpoint
CREATE INDEX "HealthArchiveSegment_stream_month_idx" ON "HealthArchiveSegment" ("streamId","monthKey");--> statement-breakpoint
CREATE INDEX "HealthArchiveSegment_stream_start_idx" ON "HealthArchiveSegment" ("streamId","minStart","maxStart");--> statement-breakpoint
CREATE INDEX "HealthReadingLocator_stream_live_start_idx" ON "HealthReadingLocator" ("streamId","start") WHERE "deleted" = false AND "start" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "HealthArchiveSegment" ADD CONSTRAINT "HealthArchiveSegment_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "HealthReadingLocator" ADD CONSTRAINT "HealthReadingLocator_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "HealthReadingLocator" ADD CONSTRAINT "HealthReadingLocator_segmentId_HealthArchiveSegment_id_fkey" FOREIGN KEY ("segmentId") REFERENCES "HealthArchiveSegment"("id") ON DELETE SET NULL;