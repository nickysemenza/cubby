ALTER TABLE "RunControlEvent" ALTER COLUMN "controllerEmail" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "RunControlEvent" ALTER COLUMN "controllerLedgerPartyId" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "RunControlEvent" ALTER COLUMN "controllerLedgerPartyShortcode" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "RunControlEvent" ALTER COLUMN "controllerLedgerPartyName" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "RunControlEvent" ALTER COLUMN "controllerLedgerPartyKind" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "RunControlEvent" DROP CONSTRAINT "RunControlEvent_action_check", ADD CONSTRAINT "RunControlEvent_action_check" CHECK ("action" IN ('prompt', 'abort', 'pause', 'resume', 'cancel', 'approve', 'reject', 'retry', 'retry_dispatch', 'wake_now', 'retry_failed_slice', 'watchdog_nudge', 'upload_evidence', 'no_evidence_available', 'escalate_sol'));