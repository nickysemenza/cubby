-- cubby:outside-transaction
DROP INDEX IF EXISTS "Email_source_key_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "Email_orderMailId_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "ImageDerivative_image_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "ImageSighting_imageId_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "ShipmentObservation_source_fingerprint_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "AiUsageDailyRollup_day_idx";--> statement-breakpoint
-- cubby:outside-transaction
DROP INDEX IF EXISTS "ShipmentItem_shipment_idx";--> statement-breakpoint
ALTER TABLE "Answer" ADD COLUMN IF NOT EXISTS "requestIdentity" text;--> statement-breakpoint
ALTER TABLE "Answer" ADD COLUMN IF NOT EXISTS "outputRevision" text;--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "Email_live_receivedAt_idx" ON "Email" ("receivedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "Email_party_messageId_idx" ON "Email" ("ledgerPartyId","messageId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "MailHandlingReceipt_runId_handledAt_id_idx" ON "MailHandlingReceipt" ("runId",("receipt" ->> 'handledAt'),"id");--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "EmailCandidateObservation_email_created_idx" ON "EmailCandidateObservation" ("emailId","createdAt" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "EmailClassificationObservation_runId_createdAt_idx" ON "EmailClassificationObservation" ("runId","createdAt","id") WHERE "runId" IS NOT NULL;
