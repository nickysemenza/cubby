CREATE TABLE "CoachingDiaryDay" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"date" text NOT NULL,
	"stamp" text NOT NULL,
	"payload" jsonb,
	"settlesAt" timestamp,
	"expiresAt" timestamp NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingDiaryDay_member_date_key" ON "CoachingDiaryDay" ("memberId","date");--> statement-breakpoint
ALTER TABLE "CoachingDiaryDay" ADD CONSTRAINT "CoachingDiaryDay_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");