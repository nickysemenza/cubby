CREATE TABLE "CoachingCheckIn" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"programId" uuid,
	"checkInDate" text NOT NULL,
	"windowFrom" text NOT NULL,
	"windowTo" text NOT NULL,
	"algorithmVersion" text NOT NULL,
	"status" text NOT NULL,
	"proposal" jsonb NOT NULL,
	"acceptedTargetKcal" integer,
	"acceptedMacroTargets" jsonb,
	"editedReason" text,
	"decidedByUserId" text,
	"decidedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingCheckIn_status_check" CHECK ("status" IN ('proposed', 'accepted', 'edited', 'skipped', 'held')),
	CONSTRAINT "CoachingCheckIn_window_check" CHECK ("windowFrom" <= "windowTo")
);
--> statement-breakpoint
CREATE TABLE "CoachingDailyState" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"date" text NOT NULL,
	"algorithmVersion" text NOT NULL,
	"scaleWeightKg" double precision,
	"weightSource" text,
	"trendWeightKg" double precision,
	"weightVelocityKgPerWeek" double precision,
	"intakeKcal" double precision,
	"intakeProteinG" double precision,
	"intakeCarbsG" double precision,
	"intakeFatG" double precision,
	"intakeFiberG" double precision,
	"intakeSource" text,
	"dayCompleteness" text NOT NULL,
	"completenessSource" text NOT NULL,
	"hasEstimates" boolean DEFAULT false NOT NULL,
	"expenditureKcal" double precision,
	"expenditureUncertaintyKcal" double precision,
	"isHeld" boolean DEFAULT false NOT NULL,
	"holdReason" text,
	"confidence" text NOT NULL,
	"inputFingerprint" text NOT NULL,
	"computedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "CoachingDailyState_weightSource_check" CHECK ("weightSource" IS NULL OR "weightSource" IN ('health_archive', 'historical_import')),
	CONSTRAINT "CoachingDailyState_intakeSource_check" CHECK ("intakeSource" IS NULL OR "intakeSource" IN ('cubby_diary', 'historical_import', 'fasting')),
	CONSTRAINT "CoachingDailyState_dayCompleteness_check" CHECK ("dayCompleteness" IN ('complete', 'partial', 'uncertain', 'fasting', 'untracked')),
	CONSTRAINT "CoachingDailyState_completenessSource_check" CHECK ("completenessSource" IN ('inferred', 'member_review', 'historical_import')),
	CONSTRAINT "CoachingDailyState_holdReason_check" CHECK ("holdReason" IS NULL OR "holdReason" IN ('insufficient_history', 'sparse_intake', 'sparse_weight', 'excessive_partial_days', 'manual_mode')),
	CONSTRAINT "CoachingDailyState_confidence_check" CHECK ("confidence" IN ('none', 'low', 'medium', 'high'))
);
--> statement-breakpoint
CREATE TABLE "CoachingDayReview" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"date" text NOT NULL,
	"completeness" text NOT NULL,
	"note" text,
	"reviewedByUserId" text NOT NULL,
	"reviewedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingDayReview_completeness_check" CHECK ("completeness" IN ('complete', 'partial', 'fasting', 'untracked'))
);
--> statement-breakpoint
CREATE TABLE "CoachingHistoryBatch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"batchKey" text NOT NULL,
	"source" text NOT NULL,
	"requestHash" text NOT NULL,
	"affectedFrom" text,
	"affectedTo" text,
	"counts" jsonb NOT NULL,
	"recomputedDays" integer DEFAULT 0 NOT NULL,
	"actorUserId" text NOT NULL,
	"oauthClientId" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "CoachingHistoryRecord" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"recordKind" text NOT NULL,
	"date" text NOT NULL,
	"source" text NOT NULL,
	"externalKey" text NOT NULL,
	"sourcePrecedenceRank" integer DEFAULT 100 NOT NULL,
	"payload" jsonb NOT NULL,
	"payloadHash" text NOT NULL,
	"provenanceNote" text,
	"batchKey" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"tombstoneReason" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingHistoryRecord_recordKind_check" CHECK ("recordKind" IN ('daily_intake', 'food_entry', 'body_measurement', 'target_snapshot', 'trend_benchmark', 'expenditure_benchmark')),
	CONSTRAINT "CoachingHistoryRecord_revision_check" CHECK ("revision" > 0),
	CONSTRAINT "CoachingHistoryRecord_precedence_check" CHECK ("sourcePrecedenceRank" >= 1 AND "sourcePrecedenceRank" <= 1000),
	CONSTRAINT "CoachingHistoryRecord_source_check" CHECK ("source" ~ '^[a-z0-9]+([_-][a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "CoachingProgram" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"effectiveFrom" text NOT NULL,
	"effectiveTo" text,
	"goalKind" text NOT NULL,
	"targetWeightKg" double precision,
	"weeklyRatePct" double precision DEFAULT 0 NOT NULL,
	"initialExpenditureKcal" double precision,
	"calorieFloorKcal" integer DEFAULT 1200 NOT NULL,
	"proteinTargetMode" text DEFAULT 'g_per_kg' NOT NULL,
	"proteinTargetValue" double precision NOT NULL,
	"fatSharePct" double precision DEFAULT 28 NOT NULL,
	"dayDistribution" jsonb NOT NULL,
	"checkInWeekday" integer DEFAULT 1 NOT NULL,
	"coachingMode" text DEFAULT 'adaptive' NOT NULL,
	"cutoverDate" text,
	"sourcePrecedence" jsonb NOT NULL,
	"activeTargetKcal" integer,
	"activeMacroTargets" jsonb,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingProgram_goalKind_check" CHECK ("goalKind" IN ('lose', 'maintain', 'gain')),
	CONSTRAINT "CoachingProgram_proteinTargetMode_check" CHECK ("proteinTargetMode" IN ('g_per_kg', 'fixed_grams')),
	CONSTRAINT "CoachingProgram_coachingMode_check" CHECK ("coachingMode" IN ('adaptive', 'manual')),
	CONSTRAINT "CoachingProgram_calorieFloor_check" CHECK ("calorieFloorKcal" >= 1200 AND "calorieFloorKcal" <= 4000),
	CONSTRAINT "CoachingProgram_checkInWeekday_check" CHECK ("checkInWeekday" >= 0 AND "checkInWeekday" <= 6),
	CONSTRAINT "CoachingProgram_rate_check" CHECK (("goalKind" = 'maintain' AND "weeklyRatePct" = 0)
        OR ("goalKind" = 'lose' AND "weeklyRatePct" > 0 AND "weeklyRatePct" <= 1.5)
        OR ("goalKind" = 'gain' AND "weeklyRatePct" > 0 AND "weeklyRatePct" <= 1.0)),
	CONSTRAINT "CoachingProgram_effectiveRange_check" CHECK ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingCheckIn_live_member_checkInDate_key" ON "CoachingCheckIn" ("memberId","checkInDate") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingCheckIn_member_checkInDate_idx" ON "CoachingCheckIn" ("memberId","checkInDate" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingDailyState_member_date_key" ON "CoachingDailyState" ("memberId","date");--> statement-breakpoint
CREATE INDEX "CoachingDailyState_member_date_desc_idx" ON "CoachingDailyState" ("memberId","date" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingDayReview_live_member_date_key" ON "CoachingDayReview" ("memberId","date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingDayReview_member_date_idx" ON "CoachingDayReview" ("memberId","date" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingHistoryBatch_member_batchKey_key" ON "CoachingHistoryBatch" ("memberId","batchKey");--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingHistoryRecord_identity_key" ON "CoachingHistoryRecord" ("memberId","recordKind","source","externalKey");--> statement-breakpoint
CREATE INDEX "CoachingHistoryRecord_live_member_kind_date_idx" ON "CoachingHistoryRecord" ("memberId","recordKind","date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingHistoryRecord_live_member_date_idx" ON "CoachingHistoryRecord" ("memberId","date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingProgram_live_member_effectiveFrom_key" ON "CoachingProgram" ("memberId","effectiveFrom") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingProgram_member_effectiveFrom_idx" ON "CoachingProgram" ("memberId","effectiveFrom" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "CoachingCheckIn" ADD CONSTRAINT "CoachingCheckIn_programId_CoachingProgram_id_fk" FOREIGN KEY ("programId") REFERENCES "CoachingProgram"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "CoachingCheckIn" ADD CONSTRAINT "CoachingCheckIn_decidedByUserId_user_id_fk" FOREIGN KEY ("decidedByUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "CoachingCheckIn" ADD CONSTRAINT "CoachingCheckIn_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingDailyState" ADD CONSTRAINT "CoachingDailyState_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingDayReview" ADD CONSTRAINT "CoachingDayReview_reviewedByUserId_user_id_fk" FOREIGN KEY ("reviewedByUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "CoachingDayReview" ADD CONSTRAINT "CoachingDayReview_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingHistoryBatch" ADD CONSTRAINT "CoachingHistoryBatch_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "CoachingHistoryBatch" ADD CONSTRAINT "CoachingHistoryBatch_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingHistoryRecord" ADD CONSTRAINT "CoachingHistoryRecord_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingProgram" ADD CONSTRAINT "CoachingProgram_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");