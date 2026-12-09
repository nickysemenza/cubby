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
ALTER TABLE "Run" DROP COLUMN IF EXISTS "commitSeq";--> statement-breakpoint

-- 8. Update order-identity SQL functions/triggers so they no longer reference dropped kernel tables
-- cubby:contract ADR 0036 retires ScopeDirty and its fence trigger function in the same non-graceful deploy.
DROP FUNCTION IF EXISTS cubby_fence_retired_order_scope();--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_move_order_scope_keys(moves jsonb) RETURNS void
LANGUAGE plpgsql AS $order_move$
BEGIN
CREATE TEMP TABLE order_scope_move ON COMMIT DROP AS
SELECT * FROM jsonb_to_recordset(moves)
  AS mapping(old_key text, tuple_key text, mapping_class text, new_key text)
WHERE old_key <> new_key;
CREATE UNIQUE INDEX ON order_scope_move (old_key);
CREATE UNIQUE INDEX ON order_scope_move (new_key);
ANALYZE order_scope_move;
CREATE TEMP TABLE order_key_move ON COMMIT DROP AS
SELECT prefix || old_key AS old_key, prefix || new_key AS new_key
FROM order_scope_move
CROSS JOIN unnest(ARRAY[
  '', 'purchaseEvent:', 'decision:', 'decision:purchaseEvent:',
  'scope-decision:purchaseEvent:', 'drift:purchaseEvent:',
  'decision:drift:purchaseEvent:', 'owned:purchaseEvent:', 'binding:event:',
  'baseline:empty:purchaseEvent:', 'binding:event:baseline:empty:purchaseEvent:'
]) AS prefix
WHERE old_key <> new_key
UNION ALL
SELECT '["purchaseEvent",' || to_json(old_key)::text || ']',
       '["purchaseEvent",' || to_json(new_key)::text || ']'
FROM order_scope_move WHERE old_key <> new_key;
CREATE UNIQUE INDEX ON order_key_move (old_key);
ANALYZE order_key_move;
CREATE OR REPLACE FUNCTION pg_temp.order_rekey_text(value text) RETURNS text
LANGUAGE sql STABLE STRICT AS $$
  SELECT coalesce((SELECT m.new_key FROM pg_temp.order_key_move m WHERE m.old_key = value), value)
$$;
-- Rewrite references in live inputs, preserving list order, receipts and history.
CREATE OR REPLACE FUNCTION pg_temp.order_rekey_json(value jsonb) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(pg_temp.order_rekey_text(value #>> '{}'))
    WHEN 'array' THEN coalesce((
      SELECT jsonb_agg(pg_temp.order_rekey_json(entry) ORDER BY ord)
      FROM jsonb_array_elements(value) WITH ORDINALITY items(entry, ord)
    ), '[]'::jsonb)
    WHEN 'object' THEN coalesce((
      SELECT jsonb_object_agg(key, pg_temp.order_rekey_json(entry))
      FROM jsonb_each(value) fields(key, entry)
    ), '{}'::jsonb)
    ELSE value END
$$;
UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
  SELECT DISTINCT pg_temp.order_rekey_text(fact.key) FROM unnest(o."factKeys") AS fact(key) ORDER BY 1)
WHERE o."factKeys" && ARRAY(SELECT old_key FROM order_key_move);
UPDATE "Decision" d SET subject = least(pg_temp.order_rekey_text(d.subject),
    coalesce(pg_temp.order_rekey_text(d.other), pg_temp.order_rekey_text(d.subject))),
  other = CASE WHEN d.other IS NOT NULL THEN greatest(pg_temp.order_rekey_text(d.subject), pg_temp.order_rekey_text(d.other)) END,
  slot = CASE WHEN d.other IS NOT NULL THEN greatest(pg_temp.order_rekey_text(d.subject), pg_temp.order_rekey_text(d.other))
    ELSE pg_temp.order_rekey_text(d.slot) END,
  field = pg_temp.order_rekey_text(d.field),
  "proposalHash" = pg_temp.order_rekey_text(d."proposalHash"),
  value = pg_temp.order_rekey_json(d.value)
FROM (
  SELECT d.id FROM "Decision" d JOIN order_key_move m ON m.old_key = d.subject
  UNION
  SELECT d.id FROM "Decision" d JOIN order_key_move m ON m.old_key = d.other
) affected
WHERE d.id = affected.id;
-- A Sweep stores a closed roster, plus the scope addresses already visited.
-- Carry its roster in the existing order so its numeric cursor stays valid.
CREATE TEMP TABLE order_sweep_run ON COMMIT DROP AS
SELECT id, input, pg_temp.order_rekey_json(input) AS successor
FROM "Run" WHERE purpose = 'sweep' AND status IN ('queued', 'running', 'paused', 'paused_auth');
CREATE TEMP TABLE order_sweep_step ON COMMIT DROP AS
SELECT s."runId", s.key, s.cursor, pg_temp.order_rekey_json(s.cursor) AS successor
FROM "RunStep" s JOIN order_sweep_run r ON r.id = s."runId"
WHERE s.key = 'reconcile_records' AND jsonb_typeof(s.cursor) = 'object';
UPDATE "Run" r SET input = move.successor FROM order_sweep_run move
WHERE r.id = move.id AND r.input IS DISTINCT FROM move.successor;
UPDATE "RunStep" s SET cursor = move.successor FROM order_sweep_step move
WHERE s."runId" = move."runId" AND s.key = move.key AND s.cursor IS DISTINCT FROM move.successor;
-- Read the canonical discovery roster while the accepted occurrence keeps its
-- own keys. Merchant payment lookups can follow the surviving Vendor while
-- accepted payment scopes retain their independent bank bindings.
UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
  SELECT DISTINCT fact.key FROM (
    SELECT unnest(o."factKeys")
    UNION ALL
    SELECT m.tuple_key FROM order_scope_move m
    WHERE m.mapping_class = 'keyed' AND m.new_key <> m.tuple_key AND o."factKeys" @> ARRAY[m.new_key]
    UNION ALL
    SELECT 'payment:order:' || substr(m.tuple_key, length('order:vendor:') + 1) FROM order_scope_move m
    WHERE m.mapping_class = 'keyed' AND o."factKeys" @> ARRAY[m.new_key]
  ) AS fact(key) ORDER BY 1)
WHERE o."factKeys" && ARRAY(SELECT new_key FROM order_scope_move WHERE mapping_class = 'keyed');
DROP TABLE order_sweep_step, order_sweep_run, order_key_move, order_scope_move;
END
$order_move$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_guard_purchase_order_identity() RETURNS trigger LANGUAGE plpgsql AS $identity$
DECLARE
  printed text := cubby_normalized_order_id(NEW."orderId");
BEGIN
  IF NEW."deletedAt" IS NOT NULL OR NEW."vendorId" IS NULL OR nullif(printed, '') IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."deletedAt" IS NULL AND OLD."vendorId" = NEW."vendorId"
    AND cubby_normalized_order_id(OLD."orderId") = printed THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT FROM "Purchase" self WHERE self.id = NEW.id AND self."deletedAt" IS NULL
      AND self."vendorId" = NEW."vendorId" AND cubby_normalized_order_id(self."orderId") = printed
  ) THEN
    RETURN NEW;
  END IF;
  -- A VOLATILE trigger reads a fresh snapshot after the lock at READ COMMITTED.
  -- Reject a stale-snapshot transaction before it can admit a second identity.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Order identity writes require read committed' USING ERRCODE = 'serialization_failure';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('vendor-order:' || NEW."vendorId" || ':' || printed, 0));
  IF EXISTS (
    SELECT FROM "Purchase" p WHERE p."vendorId" = NEW."vendorId" AND p.id <> NEW.id
      AND p."orderId" IS NOT NULL AND p."deletedAt" IS NULL
      AND md5(cubby_normalized_order_id(p."orderId")) = md5(printed)
      AND cubby_normalized_order_id(p."orderId") = printed
  ) AND NOT EXISTS (
    SELECT FROM "Purchase" p JOIN LATERAL (
      SELECT d.kind, d."actorKind" FROM "Decision" d
      WHERE d.channel = 'identity'
        AND d.subject = least('purchase:' || p.id, 'purchase:' || NEW.id)
        AND d.slot = greatest('purchase:' || p.id, 'purchase:' || NEW.id)
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) choice ON choice.kind = 'distinct' AND choice."actorKind" = 'member'
    WHERE p."vendorId" = NEW."vendorId" AND p.id <> NEW.id
      AND p."orderId" IS NOT NULL AND p."deletedAt" IS NULL
      AND md5(cubby_normalized_order_id(p."orderId")) = md5(printed)
      AND cubby_normalized_order_id(p."orderId") = printed
  ) THEN
    RAISE EXCEPTION 'This Vendor and printed order ID already have a Purchase'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'Purchase_vendor_order_identity';
  END IF;
  RETURN NEW;
END
$identity$;
