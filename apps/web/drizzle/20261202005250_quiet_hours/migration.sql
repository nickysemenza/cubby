LOCK TABLE "Ask", "KernelWake", "Pass", "ScopeDirty" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "Run" IN SHARE MODE;--> statement-breakpoint
ALTER TABLE "Ask" ADD COLUMN "admittedAt" timestamp(3);--> statement-breakpoint
ALTER TABLE "Pass" ADD COLUMN "admittedAt" timestamp(3);--> statement-breakpoint
ALTER TABLE "ScopeDirty" ADD COLUMN "admittedAt" timestamp(3);--> statement-breakpoint
UPDATE "ScopeDirty" SET "admittedAt" = now() WHERE NOT routine OR ("claimToken" IS NOT NULL AND "claimDeadline" > now());--> statement-breakpoint
UPDATE "Pass" p SET "admittedAt" = now() WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND (
  (p."claimToken" IS NOT NULL AND p."claimDeadline" > now()) OR p.cursor ? 'memberRequestedAt'
  OR EXISTS (SELECT 1 FROM "Run" r WHERE r.id = p."runId" AND (r.cause = 'member_request' OR r.trigger IN ('manual', 'foreground')))
);--> statement-breakpoint
UPDATE "Ask" SET "admittedAt" = now() WHERE "sentAt" IS NOT NULL OR state = 'sent' OR ("claimToken" IS NOT NULL AND "claimDeadline" > now());--> statement-breakpoint
UPDATE "Pass" SET cursor = (cursor - 'window') || jsonb_build_object('day', left(cursor->>'window', 10))
WHERE name = 'statement.classify-history' AND cursor ? 'window';--> statement-breakpoint
DELETE FROM "Pass" WHERE name = 'work.window';--> statement-breakpoint
ALTER TABLE "ScopeDirty" DROP COLUMN "routine";--> statement-breakpoint
ALTER TABLE "KernelWake" DROP COLUMN "routineAt";--> statement-breakpoint
ALTER TABLE "Ask" DROP CONSTRAINT "Ask_waitCause_check", ADD CONSTRAINT "Ask_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'stopped', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'device'));--> statement-breakpoint
ALTER TABLE "Pass" DROP CONSTRAINT "Pass_waitCause_check", ADD CONSTRAINT "Pass_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'stopped', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'device'));--> statement-breakpoint
ALTER TABLE "ScopeDirty" DROP CONSTRAINT "ScopeDirty_waitCause_check", ADD CONSTRAINT "ScopeDirty_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'stopped', 'configuration', 'rendition', 'sweep_turn', 'rate_limit', 'device'));