CREATE TABLE "MailboxMessage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"provider" text DEFAULT 'gmail' NOT NULL,
	"mailboxId" text NOT NULL,
	"messageId" text NOT NULL,
	"threadId" text,
	"internalDate" timestamp,
	"senderAddress" text,
	"subject" text,
	"classification" text,
	"classificationVersion" text,
	"checksum" text,
	"emailId" uuid,
	"discoveryRunId" uuid,
	"firstSeenAt" timestamp DEFAULT now() NOT NULL,
	"lastSeenAt" timestamp DEFAULT now() NOT NULL,
	"compactedAt" timestamp,
	"providerRemovedAt" timestamp,
	CONSTRAINT "MailboxMessage_classification_check" CHECK ("classification" IS NULL OR "classification" IN ('related', 'unrelated', 'uncertain'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "MailboxMessage_party_provider_mailbox_message_key" ON "MailboxMessage" ("ledgerPartyId","provider","mailboxId","messageId");--> statement-breakpoint
CREATE INDEX "MailboxMessage_emailId_idx" ON "MailboxMessage" ("emailId") WHERE "emailId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "MailboxMessage_discoveryRunId_idx" ON "MailboxMessage" ("discoveryRunId") WHERE "discoveryRunId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "MailboxMessage_party_provider_mailbox_internalDate_idx" ON "MailboxMessage" ("ledgerPartyId","provider","mailboxId","internalDate" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "MailboxMessage" ADD CONSTRAINT "MailboxMessage_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "MailboxMessage" ADD CONSTRAINT "MailboxMessage_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "MailboxMessage" ADD CONSTRAINT "MailboxMessage_discoveryRunId_Run_id_fk" FOREIGN KEY ("discoveryRunId") REFERENCES "Run"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DeviceInstall_derived_capture_insert" AFTER INSERT ON "DeviceInstall" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"appleIntelligenceAvailable","automaticWork","backgroundAlerts","bundle","lastSeenAt","osVersion","pushLastError","pushRegistration","remotePaused","updatedAt"}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DeviceInstall_derived_capture_update" AFTER UPDATE ON "DeviceInstall" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"appleIntelligenceAvailable","automaticWork","backgroundAlerts","bundle","lastSeenAt","osVersion","pushLastError","pushRegistration","remotePaused","updatedAt"}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DeviceInstall_derived_capture_delete" AFTER DELETE ON "DeviceInstall" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"appleIntelligenceAvailable","automaticWork","backgroundAlerts","bundle","lastSeenAt","osVersion","pushLastError","pushRegistration","remotePaused","updatedAt"}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_derived_capture_insert" AFTER INSERT ON "Email" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"executionPolicy","funnelPreviewState","historyId","labelIds","latestOutcomeDetail","projectionComputedAt","searchExpiresAt","searchOrigin","updatedAt"}', '{"orderKeys[*]","orderMailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_derived_capture_update" AFTER UPDATE ON "Email" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"executionPolicy","funnelPreviewState","historyId","labelIds","latestOutcomeDetail","projectionComputedAt","searchExpiresAt","searchOrigin","updatedAt"}', '{"orderKeys[*]","orderMailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_derived_capture_delete" AFTER DELETE ON "Email" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"executionPolicy","funnelPreviewState","historyId","labelIds","latestOutcomeDetail","projectionComputedAt","searchExpiresAt","searchOrigin","updatedAt"}', '{"orderKeys[*]","orderMailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Run_derived_capture_insert" AFTER INSERT ON "Run" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"auditedAt","coordinatorStartedAt","dispatchError","dispatchEventId","heartbeatAt","imported","liveProgress","ordersSeen","progress","progressEventIds","progressHistory","skipped","updated","updatedAt"}', '{"input.sources[*].orderMailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Run_derived_capture_update" AFTER UPDATE ON "Run" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"auditedAt","coordinatorStartedAt","dispatchError","dispatchEventId","heartbeatAt","imported","liveProgress","ordersSeen","progress","progressEventIds","progressHistory","skipped","updated","updatedAt"}', '{"input.sources[*].orderMailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Run_derived_capture_delete" AFTER DELETE ON "Run" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{"auditedAt","coordinatorStartedAt","dispatchError","dispatchEventId","heartbeatAt","imported","liveProgress","ordersSeen","progress","progressEventIds","progressHistory","skipped","updated","updatedAt"}', '{"input.sources[*].orderMailId"}');
