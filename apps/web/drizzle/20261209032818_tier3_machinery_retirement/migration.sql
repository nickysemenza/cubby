LOCK TABLE "Answer" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "Decision" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "LedgerParty" IN SHARE MODE;--> statement-breakpoint
LOCK TABLE "user" IN SHARE MODE;--> statement-breakpoint
LOCK TABLE "SourceOrderObservation" IN SHARE MODE;--> statement-breakpoint

-- 1. Create NeedsYouQuestion table, indexes, and CHECK constraints
CREATE TABLE "NeedsYouQuestion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"dedupeKey" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"clusterKey" text NOT NULL,
	"prompt" text NOT NULL,
	"primaryEntity" text NOT NULL,
	"primaryEntityId" uuid NOT NULL,
	"primaryShortcode" text NOT NULL,
	"secondaryEntity" text,
	"secondaryEntityId" uuid,
	"secondaryShortcode" text,
	"memberPartyId" uuid,
	"actions" jsonb NOT NULL,
	"metadata" jsonb,
	"answeredActionId" text,
	"answeredByUserId" text,
	"answeredAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "NeedsYouQuestion_kind_check" CHECK ("kind" IN ('unmapped_account', 'duplicate_or_conflict', 'ambiguous_purchaser')),
	CONSTRAINT "NeedsYouQuestion_status_check" CHECK ("status" IN ('open', 'answered', 'dismissed')),
	CONSTRAINT "NeedsYouQuestion_secondary_pair_check" CHECK (("kind" <> 'duplicate_or_conflict') OR ("secondaryEntity" IS NOT NULL AND "secondaryEntityId" IS NOT NULL AND "secondaryShortcode" IS NOT NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX "NeedsYouQuestion_dedupeKey_uidx" ON "NeedsYouQuestion" ("dedupeKey");--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_created_idx" ON "NeedsYouQuestion" ("createdAt","id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_cluster_idx" ON "NeedsYouQuestion" ("clusterKey","createdAt") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_primary_idx" ON "NeedsYouQuestion" ("primaryEntity","primaryEntityId") WHERE "status" = 'open';--> statement-breakpoint

-- 2. Add Email.labelIds and newest-first pending relevance index
ALTER TABLE "Email" ADD COLUMN IF NOT EXISTS "labelIds" text[];--> statement-breakpoint
CREATE INDEX "Email_pending_relevance_receivedAt_idx" ON "Email" ("receivedAt" DESC NULLS LAST,"shortcode" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND ("classification" IS NULL OR "classification" = 'uncertain');--> statement-breakpoint

-- 3. Add #3206 QualitySnapshot indexes
CREATE INDEX "QualitySnapshot_kind_rulesVersion_entityId_idx" ON "QualitySnapshot" ("kind","rulesVersion","entityId");--> statement-breakpoint
CREATE INDEX "QualitySnapshot_gap_checks_gin_idx" ON "QualitySnapshot" USING gin ("checks" jsonb_path_ops) WHERE jsonb_path_exists("checks", '$.* ? (@ == "gap")');--> statement-breakpoint

-- 4. Preserve & backfill Answer metadata before dropping ScopeState, Ask, and AskScope
UPDATE "Answer" a
SET "recordKey" = src."scopeKey"
FROM (
	SELECT DISTINCT ON (used->>'inputHash')
		used->>'inputHash' AS "inputHash",
		st."scopeKey"
	FROM "ScopeState" st
	CROSS JOIN LATERAL jsonb_array_elements(
		CASE WHEN jsonb_typeof(st.inputs) = 'array' THEN st.inputs ELSE '[]'::jsonb END
	) used
	WHERE st."scopeKind" = 'fields'
		AND used->>'kind' = 'answer'
		AND used->>'inputHash' IS NOT NULL
	ORDER BY
		used->>'inputHash',
		st."reconciledAt" DESC NULLS LAST,
		st."scopeKey" ASC
) src
WHERE a."recordKey" IS NULL
	AND a."inputHash" = src."inputHash";--> statement-breakpoint

UPDATE "Answer" a
SET "recordKey" = src."scopeKey"
FROM (
	SELECT DISTINCT ON (k."inputHash")
		k."inputHash",
		s."scopeKey"
	FROM "Ask" k
	JOIN "AskScope" s ON s."askId" = k.id
	WHERE s."scopeKind" IN ('record', 'fields')
	ORDER BY
		k."inputHash",
		CASE WHEN s."scopeKind" = 'record' THEN 0 ELSE 1 END ASC,
		(s."cancelledAt" IS NOT NULL) ASC,
		s."createdAt" DESC,
		s."scopeKey" ASC
) src
WHERE a."recordKey" IS NULL
	AND a."inputHash" = src."inputHash";--> statement-breakpoint

UPDATE "Answer" a
SET field = k.input->'input'->>'field'
FROM "Ask" k
WHERE a.field IS NULL
	AND k."inputHash" = a."inputHash"
	AND k.input->'input' ? 'field'
	AND jsonb_typeof(k.input->'input'->'field') = 'string';--> statement-breakpoint

UPDATE "Answer" a
SET revision = k.input->'input'->'revision'
FROM "Ask" k
WHERE a.revision IS NULL
	AND k."inputHash" = a."inputHash"
	AND coalesce(jsonb_typeof(k.input->'input'->'revision'), 'null') <> 'null';--> statement-breakpoint

UPDATE "Answer" a
SET revision = jsonb_build_object('generation', src.generation)
FROM (
	SELECT
		k."inputHash",
		CASE
			WHEN pg_input_is_valid(k.input#>>'{input,request,messages,0,content}', 'jsonb')
			THEN (k.input#>>'{input,request,messages,0,content}')::jsonb->>'endedAt'
		END AS generation
	FROM "Ask" k
	WHERE k.feature = 'run-summary'
) src
WHERE a.feature = 'run-summary'
	AND a.revision IS NULL
	AND a."inputHash" = src."inputHash"
	AND src.generation IS NOT NULL;--> statement-breakpoint

CREATE INDEX "Answer_recordKey_feature_field_idx" ON "Answer" ("recordKey","feature","field","createdAt" DESC NULLS LAST);--> statement-breakpoint

-- 5. Prune obsolete drift-approval Decision rows only
DELETE FROM "Decision"
WHERE channel = 'assignment'
	AND subject LIKE 'drift:%'
	AND field = 'approval';--> statement-breakpoint

-- 6. Retire unlinked self-sent Gmail rows via LedgerParty + user join
UPDATE "Email" e
SET status = 'excluded', "updatedAt" = now()
FROM "LedgerParty" lp
JOIN "user" u ON u.id = lp."userId"
WHERE e."ledgerPartyId" = lp.id
	AND e."deletedAt" IS NULL
	AND e.provider = 'gmail'
	AND e.status NOT IN ('excluded', 'deleted')
	AND (
		coalesce(e."labelIds", ARRAY[]::text[]) && ARRAY['SENT', 'DRAFT']::text[]
		OR lower(btrim(coalesce(substring(e.sender from '<([^>]+)>'), e.sender, ''))) = lower(btrim(u.email))
	)
	AND NOT EXISTS (
		SELECT 1 FROM "SourceOrderObservation" soo
		WHERE soo."emailId" = e.id AND soo."purchaseId" IS NOT NULL
	)
	AND NOT EXISTS (
		SELECT 1 FROM "Decision" d
		WHERE d.subject = 'email:' || e.id::text
			AND d.channel = 'assignment'
			AND d.slot LIKE 'link:%'
			AND d.value->>'decision' = 'linked'
	);--> statement-breakpoint

-- 7. Drop the 10 retired kernel tables and Run.commitSeq (FK-safe order)
ALTER TABLE "AskScope" DROP CONSTRAINT IF EXISTS "AskScope_askId_Ask_id_fk";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel WorkItem projection in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "WorkItem";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel Drift table in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "Drift";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel AskScope table after backfilling Answer.recordKey in the same non-graceful deploy.
DROP TABLE IF EXISTS "AskScope";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel Ask table after backfilling Answer.field and Answer.revision in the same non-graceful deploy.
DROP TABLE IF EXISTS "Ask";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel ScopeDirty queue in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "ScopeDirty";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel ScopeState table after backfilling Answer.recordKey in the same non-graceful deploy.
DROP TABLE IF EXISTS "ScopeState";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel EvidenceBinding table in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "EvidenceBinding";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel RecordKey table in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "RecordKey";--> statement-breakpoint
-- cubby:contract ADR 0036 retires kernel StatementHistorySelection table in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "StatementHistorySelection";--> statement-breakpoint
-- cubby:contract ADR 0036 retires cutover ManualEntry scaffolding in the same non-graceful deploy as its last readers and writers.
DROP TABLE IF EXISTS "ManualEntry";--> statement-breakpoint
-- cubby:contract ADR 0036 retires RunDO and Run.commitSeq in the same non-graceful deploy as its last readers and writers.
ALTER TABLE "Run" DROP COLUMN IF EXISTS "commitSeq";
