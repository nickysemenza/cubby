CREATE TABLE "HealthOrigin" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "HealthOrigin_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"streamId" integer NOT NULL,
	"hash" text NOT NULL,
	"source" text NOT NULL,
	"unit" text,
	"envelope" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "HealthReading" (
	"uuid" uuid,
	"start" timestamp,
	"end" timestamp,
	"value" double precision,
	"streamId" integer,
	"originId" integer,
	"parts" smallint DEFAULT 0 NOT NULL,
	"flags" smallint DEFAULT 0 NOT NULL,
	"label" text,
	"extra" text,
	CONSTRAINT "HealthReading_pkey" PRIMARY KEY("streamId","uuid")
);
--> statement-breakpoint
CREATE TABLE "HealthReadingPart" (
	"streamId" integer,
	"uuid" uuid,
	"index" smallint,
	"data" text NOT NULL,
	CONSTRAINT "HealthReadingPart_pkey" PRIMARY KEY("streamId","uuid","index")
);
--> statement-breakpoint
CREATE TABLE "HealthStream" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "HealthStream_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"memberId" uuid NOT NULL,
	"type" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "HealthOrigin_stream_hash" ON "HealthOrigin" ("streamId","hash");--> statement-breakpoint
CREATE INDEX "HealthReading_time" ON "HealthReading" ("streamId","start");--> statement-breakpoint
CREATE UNIQUE INDEX "HealthStream_member_type" ON "HealthStream" ("memberId","type");--> statement-breakpoint
ALTER TABLE "HealthOrigin" ADD CONSTRAINT "HealthOrigin_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id");--> statement-breakpoint
ALTER TABLE "HealthReading" ADD CONSTRAINT "HealthReading_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id");--> statement-breakpoint
ALTER TABLE "HealthReadingPart" ADD CONSTRAINT "HealthReadingPart_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id");--> statement-breakpoint
ALTER TABLE "HealthStream" ADD CONSTRAINT "HealthStream_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
-- The phone still holds every original and imports its history again.
-- A new connection starts with empty checkpoints. Connected-app permissions stay.
UPDATE "HealthConnection" SET "revokedAt" = now(), "types" = '{}', "checks" = NULL, "run" = NULL
WHERE "revokedAt" IS NULL;--> statement-breakpoint
DELETE FROM "HealthCoverage";--> statement-breakpoint
-- cubby:contract the phone re-imports this history; Health is offline while the Worker deploys
DROP TABLE "HealthSample";--> statement-breakpoint
-- cubby:contract the phone re-imports this history; Health is offline while the Worker deploys
DROP TABLE "HealthSamplePart";
