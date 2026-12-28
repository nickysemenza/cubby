UPDATE "EntityAttachment"
SET "documentKind" = CASE "documentKind"
  WHEN 'sales_order' THEN 'order_confirmation'
  WHEN 'estimate' THEN 'quote'
  ELSE 'other'
END
WHERE "documentKind" IS NOT NULL
  AND "documentKind" NOT IN ('order_confirmation', 'invoice', 'receipt', 'quote', 'contract', 'statement', 'other');--> statement-breakpoint
UPDATE "BrowserRepairProposal"
SET "status" = CASE
  WHEN "status" = 'partially_applied' THEN 'applied'
  ELSE 'findings_only'
END
WHERE "status" NOT IN ('findings_only', 'applied', 'reverted');--> statement-breakpoint
UPDATE "ImageDerivative"
SET "status" = 'failed'
WHERE "status" = 'abandoned';--> statement-breakpoint
UPDATE "RunControlEvent"
SET "action" = CASE "action"
  WHEN 'abort' THEN 'cancel'
  WHEN 'escalate_sol' THEN 'retry'
  WHEN 'watchdog_nudge' THEN 'wake_now'
  ELSE "action"
END
WHERE "action" IN ('abort', 'escalate_sol', 'watchdog_nudge');--> statement-breakpoint
DELETE FROM "RunControlEvent"
WHERE "action" NOT IN ('prompt', 'pause', 'resume', 'cancel', 'retry', 'retry_dispatch', 'wake_now', 'retry_failed_slice');--> statement-breakpoint
UPDATE "AuditLog"
SET "writeSource" = CASE "writeSource"
  WHEN 'chrome_capture' THEN 'capture'
  WHEN 'native_capture' THEN 'capture'
  WHEN 'approved_repair' THEN 'pi_repair'
  ELSE "writeSource"
END
WHERE "writeSource" IN ('chrome_capture', 'native_capture', 'approved_repair');--> statement-breakpoint
ALTER TABLE "EntityAttachment" ADD CONSTRAINT "EntityAttachment_documentKind_value_check" CHECK ("documentKind" IS NULL OR "documentKind" IN ('order_confirmation', 'invoice', 'receipt', 'quote', 'contract', 'statement', 'other'));--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_status_check", ADD CONSTRAINT "BrowserRepairProposal_status_check" CHECK ("status" IN ('findings_only', 'applied', 'reverted'));--> statement-breakpoint
ALTER TABLE "ImageDerivative" DROP CONSTRAINT "ImageDerivative_status_check", ADD CONSTRAINT "ImageDerivative_status_check" CHECK ("status" IN ('pending', 'ready', 'skipped', 'failed'));--> statement-breakpoint
ALTER TABLE "RunControlEvent" DROP CONSTRAINT "RunControlEvent_action_check", ADD CONSTRAINT "RunControlEvent_action_check" CHECK ("action" IN ('prompt', 'pause', 'resume', 'cancel', 'retry', 'retry_dispatch', 'wake_now', 'retry_failed_slice'));
