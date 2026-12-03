ALTER TABLE "RunControlEvent" DROP CONSTRAINT "RunControlEvent_paid_over_budget_check";--> statement-breakpoint
ALTER TABLE "RunControlEvent" DROP COLUMN "paidOverBudgetUsd";--> statement-breakpoint
-- A member's "Run now, paid allowed" grant also resumed its Run; its audit row keeps that meaning.
UPDATE "RunControlEvent" SET action = 'resume' WHERE action = 'run_now_paid';--> statement-breakpoint
-- Work parked by the household automatic-AI stop becomes due again.
UPDATE "Ask" SET "waitCause" = NULL, "availableAt" = now() WHERE "waitCause" = 'stopped';--> statement-breakpoint
UPDATE "Pass" SET "waitCause" = NULL, "availableAt" = now(), "wakeVersion" = "wakeVersion" + 1 WHERE "waitCause" = 'stopped';--> statement-breakpoint
UPDATE "ScopeDirty" SET "waitCause" = NULL, "availableAt" = now() WHERE "waitCause" = 'stopped';--> statement-breakpoint
-- Runs parked on a paid offer take the funding-stop shape. Their run.execute Pass parked with no
-- deadline, so it becomes due and resumes the Run from its cursor unless a funding wait is pending.
WITH parked AS (
  UPDATE "Run" SET status = 'paused_auth', "failureCode" = 'execution_limit',
    "dispatchError" = 'Waiting for AI funding.', "updatedAt" = now()
  WHERE "endedAt" IS NULL AND status IN ('paused', 'paused_auth')
    AND ("dispatchError" LIKE 'Confirm one paid request %'
      OR "dispatchError" IN ('Paid request has no verified maximum price.',
        'Waiting for household funding for the approved maximum.',
        'Waiting for the exact provider request the member authorized.'))
  RETURNING id
)
UPDATE "Pass" p SET "availableAt" = now(), "waitCause" = NULL,
  "wakeVersion" = p."wakeVersion" + 1, "updatedAt" = now()
FROM parked r WHERE p.name = 'run.execute' AND p.key = r.id::text
  AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL
  AND (p."waitCause" = 'funding' OR p."claimToken" IS NOT NULL);--> statement-breakpoint
-- Published paid-retry approval holds have no member action left; republication derives the rest.
UPDATE "ScopeState" SET gaps = coalesce((
  SELECT jsonb_agg(gap) FROM jsonb_array_elements(gaps) gap
  WHERE gap->>'holdKind' IS DISTINCT FROM 'paid_spend'), '[]'::jsonb)
WHERE gaps @> '[{"holdKind": "paid_spend"}]'::jsonb;--> statement-breakpoint
-- The household AI budget settings and the automatic-AI stop switch.
DELETE FROM "AppSettings" WHERE id IN ('00000000-0000-4000-8000-000000000077', '00000000-0000-4000-8000-000000000080');--> statement-breakpoint
ALTER TABLE "RunControlEvent" DROP CONSTRAINT "RunControlEvent_action_check", ADD CONSTRAINT "RunControlEvent_action_check" CHECK ("action" IN ('prompt', 'abort', 'pause', 'resume', 'cancel', 'approve', 'reject', 'retry', 'retry_dispatch', 'upload_evidence', 'no_evidence_available', 'escalate_sol'));--> statement-breakpoint
ALTER TABLE "Ask" DROP CONSTRAINT "Ask_waitCause_check", ADD CONSTRAINT "Ask_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'device'));--> statement-breakpoint
ALTER TABLE "Pass" DROP CONSTRAINT "Pass_waitCause_check", ADD CONSTRAINT "Pass_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'device'));--> statement-breakpoint
ALTER TABLE "ScopeDirty" DROP CONSTRAINT "ScopeDirty_waitCause_check", ADD CONSTRAINT "ScopeDirty_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'device'));
