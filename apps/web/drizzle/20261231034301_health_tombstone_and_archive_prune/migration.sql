CREATE TABLE "HealthArchiveFailure" (
	"streamId" integer,
	"monthKey" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"lastError" text NOT NULL,
	"nextRetryAt" timestamp NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "HealthArchiveFailure_pkey" PRIMARY KEY("streamId","monthKey")
);
--> statement-breakpoint
CREATE TABLE "HealthReadingTombstone" (
	"streamId" integer,
	"uuid" uuid,
	"activeMonthKey" text,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"reconciledAt" timestamp DEFAULT now(),
	CONSTRAINT "HealthReadingTombstone_pkey" PRIMARY KEY("streamId","uuid")
);
--> statement-breakpoint
ALTER TABLE "HealthArchiveDeletion" ADD COLUMN "reservationExpiresAt" timestamp;--> statement-breakpoint
ALTER TABLE "HealthArchiveSegment" ADD COLUMN "uuidBloom" bytea;--> statement-breakpoint
ALTER TABLE "HealthArchiveSegment" ADD COLUMN "supersededAt" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "HealthArchiveSegment_stream_month_live_uidx" ON "HealthArchiveSegment" ("streamId","monthKey") WHERE "supersededAt" IS NULL AND "erasedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "HealthReadingTombstone_unreconciled_idx" ON "HealthReadingTombstone" ("streamId","updatedAt") WHERE "reconciledAt" IS NULL;--> statement-breakpoint
ALTER TABLE "HealthArchiveFailure" ADD CONSTRAINT "HealthArchiveFailure_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "HealthReadingTombstone" ADD CONSTRAINT "HealthReadingTombstone_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id") ON DELETE CASCADE;