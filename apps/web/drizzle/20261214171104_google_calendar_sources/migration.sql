CREATE TABLE "GoogleCalendarEvent" (
	"sourceId" uuid,
	"generation" bigint,
	"remoteEventId" text,
	"iCalUid" text,
	"etag" text,
	"remoteUpdatedAt" timestamp with time zone,
	"status" text NOT NULL,
	"eventType" text DEFAULT 'default' NOT NULL,
	"selfResponseStatus" text,
	"summary" text,
	"location" text,
	"htmlLink" text,
	"allDay" boolean,
	"startDate" text,
	"endDateExclusive" text,
	"startAt" timestamp with time zone,
	"endAt" timestamp with time zone,
	"startTimeZone" text,
	"endTimeZone" text,
	"recurrence" jsonb,
	"recurringEventId" text,
	"originalStartDate" text,
	"originalStartAt" timestamp with time zone,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "GoogleCalendarEvent_pkey" PRIMARY KEY("sourceId","generation","remoteEventId")
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarOccurrence" (
	"sourceId" uuid,
	"generation" bigint,
	"occurrenceId" text,
	"masterRemoteEventId" text NOT NULL,
	"remoteEventId" text NOT NULL,
	"iCalUid" text,
	"originalStartKey" text NOT NULL,
	"summary" text NOT NULL,
	"location" text,
	"htmlLink" text,
	"eventType" text DEFAULT 'default' NOT NULL,
	"allDay" boolean NOT NULL,
	"recurring" boolean NOT NULL,
	"startDate" text NOT NULL,
	"endDateExclusive" text NOT NULL,
	"startAt" timestamp with time zone,
	"endAt" timestamp with time zone,
	"timeZone" text,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "GoogleCalendarOccurrence_pkey" PRIMARY KEY("sourceId","generation","occurrenceId")
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarSource" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"accountId" text,
	"remoteCalendarId" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"backgroundColor" text NOT NULL,
	"timeZone" text,
	"accessRole" text,
	"primary" boolean DEFAULT false NOT NULL,
	"isCubbySubscription" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"memberId" uuid,
	"unavailableAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarSync" (
	"sourceId" uuid PRIMARY KEY,
	"syncToken" text,
	"activeGeneration" bigint DEFAULT 1 NOT NULL,
	"pendingGeneration" bigint,
	"pageToken" text,
	"mode" text DEFAULT 'idle' NOT NULL,
	"queryVersion" integer DEFAULT 1 NOT NULL,
	"leaseId" uuid,
	"leaseUntil" timestamp with time zone,
	"lastAttemptAt" timestamp with time zone,
	"lastSuccessAt" timestamp with time zone,
	"nextAttemptAt" timestamp with time zone,
	"failureCount" integer DEFAULT 0 NOT NULL,
	"lastErrorCode" text,
	"lastErrorMessage" text,
	"lastErrorAt" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"materializedStartDate" text,
	"materializedEndDateExclusive" text,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarSyncReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"accountId" text,
	"sourceId" uuid,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"eventsUpserted" integer DEFAULT 0 NOT NULL,
	"eventsDeleted" integer DEFAULT 0 NOT NULL,
	"durationMs" integer DEFAULT 0 NOT NULL,
	"errorCode" text,
	"errorMessage" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_iCalUid_idx" ON "GoogleCalendarEvent" ("sourceId","generation","iCalUid");--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_exception_at_idx" ON "GoogleCalendarEvent" ("sourceId","generation","recurringEventId","originalStartAt");--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_exception_date_idx" ON "GoogleCalendarEvent" ("sourceId","generation","recurringEventId","originalStartDate");--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_master_idx" ON "GoogleCalendarEvent" ("sourceId","generation") WHERE "recurrence" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "GoogleCalendarOccurrence_overlap_idx" ON "GoogleCalendarOccurrence" ("sourceId","generation","startDate","endDateExclusive");--> statement-breakpoint
CREATE INDEX "GoogleCalendarOccurrence_master_idx" ON "GoogleCalendarOccurrence" ("sourceId","generation","masterRemoteEventId");--> statement-breakpoint
CREATE UNIQUE INDEX "GoogleCalendarSource_account_remote_key" ON "GoogleCalendarSource" ("accountId","remoteCalendarId");--> statement-breakpoint
CREATE UNIQUE INDEX "GoogleCalendarSource_virtual_remote_key" ON "GoogleCalendarSource" ("remoteCalendarId") WHERE "accountId" IS NULL;--> statement-breakpoint
CREATE INDEX "GoogleCalendarSource_account_enabled_idx" ON "GoogleCalendarSource" ("accountId","enabled");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSource_memberId_idx" ON "GoogleCalendarSource" ("memberId");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSync_due_idx" ON "GoogleCalendarSync" ("nextAttemptAt","leaseUntil");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSyncReceipt_createdAt_idx" ON "GoogleCalendarSyncReceipt" ("createdAt");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSyncReceipt_sourceId_idx" ON "GoogleCalendarSyncReceipt" ("sourceId","createdAt");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSyncReceipt_accountId_idx" ON "GoogleCalendarSyncReceipt" ("accountId","createdAt");--> statement-breakpoint
ALTER TABLE "GoogleCalendarEvent" ADD CONSTRAINT "GoogleCalendarEvent_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarOccurrence" ADD CONSTRAINT "GoogleCalendarOccurrence_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSource" ADD CONSTRAINT "GoogleCalendarSource_accountId_account_id_fk" FOREIGN KEY ("accountId") REFERENCES "account"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSource" ADD CONSTRAINT "GoogleCalendarSource_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSync" ADD CONSTRAINT "GoogleCalendarSync_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSyncReceipt" ADD CONSTRAINT "GoogleCalendarSyncReceipt_accountId_account_id_fk" FOREIGN KEY ("accountId") REFERENCES "account"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSyncReceipt" ADD CONSTRAINT "GoogleCalendarSyncReceipt_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE SET NULL;