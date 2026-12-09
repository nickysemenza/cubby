-- 1. StandingRule: generic triage rules (RUL-…) for finance, email and purchase.
CREATE TABLE IF NOT EXISTS "StandingRule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"domain" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"source" text DEFAULT 'member' NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"label" text NOT NULL,
	"match" jsonb NOT NULL,
	"outcome" jsonb NOT NULL,
	"confidence" double precision,
	"hitCount" integer DEFAULT 0 NOT NULL,
	"lastMatchedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "StandingRule_domain_check" CHECK ("domain" IN ('finance', 'email', 'purchase')),
	CONSTRAINT "StandingRule_status_check" CHECK ("status" IN ('proposed', 'active', 'disabled')),
	CONSTRAINT "StandingRule_source_check" CHECK ("source" IN ('member', 'ai')),
	CONSTRAINT "StandingRule_confidence_check" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "StandingRule_shortcode_uidx" ON "StandingRule" ("shortcode");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "StandingRule_live_domain_status_priority_idx" ON "StandingRule" ("domain","status","priority") WHERE "deletedAt" IS NULL;--> statement-breakpoint

-- 2. NeedsYouQuestion: add the triage_decision kind.
ALTER TABLE "NeedsYouQuestion" DROP CONSTRAINT IF EXISTS "NeedsYouQuestion_kind_check", ADD CONSTRAINT "NeedsYouQuestion_kind_check" CHECK ("kind" IN ('unmapped_account', 'duplicate_or_conflict', 'ambiguous_purchaser', 'triage_decision'));--> statement-breakpoint

-- 3. NeedsYouQuestion: a duplicate card names one compared record or none (candidates in metadata).
ALTER TABLE "NeedsYouQuestion" DROP CONSTRAINT IF EXISTS "NeedsYouQuestion_secondary_pair_check", ADD CONSTRAINT "NeedsYouQuestion_secondary_pair_check" CHECK (("kind" <> 'duplicate_or_conflict') OR ("secondaryEntity" IS NOT NULL AND "secondaryEntityId" IS NOT NULL AND "secondaryShortcode" IS NOT NULL) OR ("secondaryEntity" IS NULL AND "secondaryEntityId" IS NULL AND "secondaryShortcode" IS NULL));--> statement-breakpoint

-- 4. Consolidate open per-pair bank duplicate questions (dedupeKey
--    `duplicate:bank:<record>:<candidate>`) into one card per statement record
--    (dedupeKey `duplicate:bank:<record>`), clustered by
--    `finance:<account>:<normalizedMerchant>:<direction>` (the SQL twin of
--    `financeClusterKey`). Re-running finds no open per-pair rows and the
--    insert upserts on dedupeKey, so the step is idempotent.
INSERT INTO "NeedsYouQuestion" (
	"dedupeKey", "kind", "status", "clusterKey", "prompt",
	"primaryEntity", "primaryEntityId", "primaryShortcode",
	"secondaryEntity", "secondaryEntityId", "secondaryShortcode",
	"memberPartyId", "actions", "metadata", "createdAt", "updatedAt"
)
SELECT
	'duplicate:bank:' || g."primaryEntityId"::text,
	'duplicate_or_conflict',
	'open',
	'finance:' || lower(coalesce(fa.shortcode, 'unassigned')) || ':'
		|| coalesce(nullif(rtrim(left(replace(trim(regexp_replace(lower(
			coalesce(nullif(trim(r.merchant), ''), r."rawDescription", '')
		), '[^a-z]+', ' ', 'g')), ' ', '-'), 60), '-'), ''), 'unknown') || ':'
		|| CASE WHEN r."amountMinor" > 0 THEN 'outflow' ELSE 'inflow' END,
	CASE WHEN g.n = 1
		THEN 'Is this statement record the same transaction as the existing bank transaction?'
		ELSE 'Is this statement record the same transaction as one of ' || g.n || ' existing bank transactions?'
	END,
	'sourceTransactionRecord',
	g."primaryEntityId",
	g."primaryShortcode",
	CASE WHEN g.n = 1 THEN 'financialTransaction' END,
	CASE WHEN g.n = 1 THEN (g.candidates->0->>'id')::uuid END,
	CASE WHEN g.n = 1 THEN g.candidates->0->>'shortcode' END,
	g."memberPartyId",
	g."mergeActions" || jsonb_build_array(jsonb_build_object(
		'id', 'distinct:all',
		'label', CASE WHEN g.n = 1
			THEN 'Different transactions (' || (g.candidates->0->>'shortcode') || ')'
			ELSE 'Different from all ' || g.n || ' candidates'
		END,
		'kind', 'keep_distinct',
		'payload', jsonb_build_object(
			'sourceRecordId', g."primaryEntityId"::text,
			'eventId', g."eventId",
			'secondaryEntity', 'financialTransaction',
			'candidateIds', g."candidateIds"
		)
	)),
	jsonb_build_object(
		'candidates', g.candidates,
		'eventId', g."eventId",
		'consolidatedPairs', g.n
	),
	g."createdAt",
	now()
FROM (
	SELECT
		c."primaryEntityId",
		min(c."primaryShortcode") AS "primaryShortcode",
		(array_agg(c."memberPartyId" ORDER BY c."createdAt", c.id) FILTER (WHERE c."memberPartyId" IS NOT NULL))[1] AS "memberPartyId",
		(array_agg(c."eventId" ORDER BY c."createdAt", c.id) FILTER (WHERE c."eventId" IS NOT NULL))[1] AS "eventId",
		min(c."createdAt") AS "createdAt",
		count(*)::int AS n,
		jsonb_agg(jsonb_build_object(
			'entity', 'financialTransaction',
			'id', c."secondaryEntityId"::text,
			'shortcode', c."secondaryShortcode"
		) ORDER BY c."secondaryShortcode") AS candidates,
		jsonb_agg(c."secondaryEntityId"::text ORDER BY c."secondaryShortcode") AS "candidateIds",
		jsonb_agg(jsonb_build_object(
			'id', 'same:' || c."secondaryEntityId"::text,
			'label', 'Same transaction (' || c."secondaryShortcode" || ')',
			'kind', 'merge_same',
			'payload', jsonb_build_object(
				'sourceRecordId', c."primaryEntityId"::text,
				'eventId', c."eventId",
				'transactionId', c."secondaryEntityId"::text,
				'secondaryEntity', 'financialTransaction',
				'secondaryId', c."secondaryEntityId"::text,
				'secondaryShortcode', c."secondaryShortcode"
			)
		) ORDER BY c."secondaryShortcode") AS "mergeActions"
	FROM (
		SELECT DISTINCT ON (q."primaryEntityId", q."secondaryEntityId")
			q.id, q."primaryEntityId", q."primaryShortcode", q."secondaryEntityId",
			q."secondaryShortcode", q."memberPartyId", q."createdAt",
			q.actions->0->'payload'->>'eventId' AS "eventId"
		FROM "NeedsYouQuestion" q
		WHERE q.kind = 'duplicate_or_conflict'
			AND q.status = 'open'
			AND q."primaryEntity" = 'sourceTransactionRecord'
			AND q."secondaryEntity" = 'financialTransaction'
			AND q."dedupeKey" LIKE 'duplicate:bank:%:%'
		ORDER BY q."primaryEntityId", q."secondaryEntityId", q."createdAt", q.id
	) c
	GROUP BY c."primaryEntityId"
) g
LEFT JOIN "SourceTransactionRecord" r ON r.id = g."primaryEntityId"
LEFT JOIN "SourceTransactionRecord" o ON o.id = r."eventId"
LEFT JOIN "FinancialAccount" fa ON fa.id = o."accountId"
ON CONFLICT ("dedupeKey") DO UPDATE SET
	"clusterKey" = EXCLUDED."clusterKey",
	"prompt" = EXCLUDED."prompt",
	"secondaryEntity" = EXCLUDED."secondaryEntity",
	"secondaryEntityId" = EXCLUDED."secondaryEntityId",
	"secondaryShortcode" = EXCLUDED."secondaryShortcode",
	"memberPartyId" = EXCLUDED."memberPartyId",
	"actions" = EXCLUDED."actions",
	"metadata" = EXCLUDED."metadata",
	"updatedAt" = now()
WHERE "NeedsYouQuestion".status = 'open';--> statement-breakpoint

UPDATE "NeedsYouQuestion"
SET status = 'dismissed', "updatedAt" = now()
WHERE kind = 'duplicate_or_conflict'
	AND status = 'open'
	AND "primaryEntity" = 'sourceTransactionRecord'
	AND "secondaryEntity" = 'financialTransaction'
	AND "dedupeKey" LIKE 'duplicate:bank:%:%';
