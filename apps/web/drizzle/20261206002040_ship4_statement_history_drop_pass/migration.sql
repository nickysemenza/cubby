LOCK TABLE "AskScope" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
LOCK TABLE "Run" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint

-- 1. Create StatementHistorySelection table
CREATE TABLE "StatementHistorySelection" (
	"selection" uuid PRIMARY KEY,
	"memberUserId" text NOT NULL,
	"runId" uuid,
	"cursor" jsonb NOT NULL,
	"doneAt" timestamp,
	"failureWorkPublished" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "StatementHistorySelection_open_idx" ON "StatementHistorySelection" ("createdAt","selection") WHERE "doneAt" IS NULL;
--> statement-breakpoint
CREATE INDEX "StatementHistorySelection_unpublished_failures_idx" ON "StatementHistorySelection" ("selection") WHERE NOT "failureWorkPublished";
--> statement-breakpoint

-- 2. Backfill non-cancelled statement.classify-history rows from "Pass"
INSERT INTO "StatementHistorySelection" (
	"selection",
	"memberUserId",
	"runId",
	"cursor",
	"doneAt",
	"failureWorkPublished",
	"createdAt",
	"updatedAt"
)
SELECT
	p.key::uuid,
	p.cursor->>'member',
	p."runId",
	p.cursor,
	p."doneAt",
	coalesce((p.cursor->>'failureWorkPublished')::boolean, false),
	p."createdAt",
	p."updatedAt"
FROM "Pass" p
WHERE p.name = 'statement.classify-history'
	AND p."cancelledAt" IS NULL
	AND pg_input_is_valid(p.key, 'uuid')
	AND jsonb_typeof(p.cursor) = 'object'
	AND p.cursor->>'member' IS NOT NULL
ON CONFLICT ("selection") DO NOTHING;
--> statement-breakpoint

-- 3a. Adopt any legacy pre-Ship-4 live Runs onto RunDO (commitSeq = 0)
UPDATE "Run"
SET "commitSeq" = 0,
	"updatedAt" = now()
WHERE "commitSeq" IS NULL
	AND status IN ('running', 'paused', 'paused_auth', 'paused_offline')
	AND "deletedAt" IS NULL
	AND "retiredAt" IS NULL
	AND purpose IN (
		'shop_sync',
		'mail_discovery',
		'mail_import',
		'photo_inventory',
		'sweep',
		'maintenance',
		'mail_reclassify'
	);
--> statement-breakpoint

-- 3b. Convert active legacy run.execute AskScope links so adopted Runs never lose Ask wakes
INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
SELECT DISTINCT "askId", 'run', "runId"::text, "runId"
FROM "AskScope"
WHERE "scopeKind" = 'pass'
	AND "scopeKey" LIKE 'run.execute:%'
	AND "runId" IS NOT NULL
	AND "cancelledAt" IS NULL
ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE
	SET "cancelledAt" = NULL
	WHERE "AskScope"."cancelledAt" IS NOT NULL;
--> statement-breakpoint

-- 4. Safety check: abort if unknown unfinished Passes OR non-RunDO live run.execute Passes remain
DO $$
DECLARE
	unknown_unfinished int;
	legacy_unadopted_runs int;
BEGIN
	SELECT count(*) INTO unknown_unfinished
	FROM "Pass"
	WHERE "doneAt" IS NULL
		AND "cancelledAt" IS NULL
		AND name NOT IN (
			'run.execute',
			'runs.reconcile',
			'runs.retire-hosted-turns',
			'derived.snapshot',
			'embedding.sync',
			'photo-embedding.sync',
			'retention',
			'kernel.recheck-cause',
			'purchase.discovery',
			'purchase.mailbox-discovery',
			'purchase.recorded-order-history',
			'shop.discovery',
			'household.drain',
			'mail.admission-release',
			'calendar.invalidate',
			'location.inventory',
			'image.metadata',
			'statement.classify-history',
			'fields.reconcile',
			'mail.check'
		);
	IF unknown_unfinished > 0 THEN
		RAISE EXCEPTION 'Aborting Pass drop: % unknown unfinished Pass rows remain', unknown_unfinished;
	END IF;

	SELECT count(*) INTO legacy_unadopted_runs
	FROM "Pass" p
	JOIN "Run" r ON r.id = p."runId"
	WHERE p.name = 'run.execute'
		AND p."doneAt" IS NULL
		AND p."cancelledAt" IS NULL
		AND r."commitSeq" IS NULL
		AND r."deletedAt" IS NULL
		AND r."retiredAt" IS NULL
		AND r.status IN ('running', 'paused', 'paused_auth', 'paused_offline');
	IF legacy_unadopted_runs > 0 THEN
		RAISE EXCEPTION 'Aborting Pass drop: % live run.execute Pass rows still point to Runs with commitSeq IS NULL', legacy_unadopted_runs;
	END IF;
END $$;
--> statement-breakpoint

-- 5. Drop the retired "Pass" table (keep AskScope + RunStep.cursor/pausedReason/pausedUntil intact)
DROP TABLE "Pass";
