-- ADR 0029 kernel storage cutover: dependents resolve from current rows, so
-- the ScopeDep, FactKey and KeyRev tables retire. Order observations and
-- manual entries keep their kernel keys in a GIN-indexed `factKeys` column.
ALTER TABLE "ManualEntry" ADD COLUMN "factKeys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "ScopeDirty" ADD COLUMN "memberDecided" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD COLUMN "factKeys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
DO $backfill$
BEGIN
  IF to_regclass('public."FactKey"') IS NOT NULL THEN
    UPDATE "SourceOrderObservation" observation SET "factKeys" = stored.keys
    FROM (
      SELECT "factId"::uuid AS id, array_agg(DISTINCT key ORDER BY key) AS keys
      FROM "FactKey" WHERE "factKind" = 'orderObservation'
      GROUP BY "factId"
    ) stored
    WHERE observation.id = stored.id;
    UPDATE "ManualEntry" entry SET "factKeys" = stored.keys
    FROM (
      SELECT "factId"::uuid AS id, array_agg(DISTINCT key ORDER BY key) AS keys
      FROM "FactKey" WHERE "factKind" = 'manualEntry'
      GROUP BY "factId"
    ) stored
    WHERE entry.id = stored.id;
  END IF;
END
$backfill$;--> statement-breakpoint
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
CREATE TEMP TABLE order_state_move ON COMMIT DROP AS
SELECT s."scopeKind", s."scopeKey" FROM "ScopeState" s
JOIN order_scope_move m ON m.old_key = s."scopeKey" AND m.old_key <> m.new_key
WHERE s."scopeKind" = 'purchaseEvent'
UNION
SELECT s."scopeKind", s."scopeKey" FROM "ScopeState" s
JOIN order_scope_move m ON m.old_key = s."mergedIntoKey" AND m.old_key <> m.new_key
WHERE s."scopeKind" = 'purchaseEvent'
UNION
-- Scopes whose last run read a moved key. A Vendor merge is rare and
-- member-initiated, so it scans the stored inputs instead of an index.
SELECT s."scopeKind", s."scopeKey" FROM "ScopeState" s
WHERE (s.inputs::text || ' ' || coalesce(s."reconciliationBasis"::text, '') || ' ' || s.gaps::text)
  LIKE ANY (ARRAY(SELECT '%' || old_key || '%' FROM order_key_move));
CREATE UNIQUE INDEX ON order_state_move ("scopeKind", "scopeKey");
ANALYZE order_state_move;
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
-- Match the kernel's canonical JSON serialization before hashing a rewritten
-- approval. Canonical member keys are ASCII, and numbers use JS number bounds.
CREATE OR REPLACE FUNCTION pg_temp.order_rekey_canonical(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $canonical$
  SELECT CASE jsonb_typeof(value)
    WHEN 'array' THEN '[' || coalesce((
      SELECT string_agg(pg_temp.order_rekey_canonical(entry), ',' ORDER BY ord)
      FROM jsonb_array_elements(value) WITH ORDINALITY items(entry, ord)
    ), '') || ']'
    WHEN 'object' THEN '{' || coalesce((
      SELECT string_agg(to_json(key)::text || ':' || pg_temp.order_rekey_canonical(entry), ',' ORDER BY key COLLATE "C")
      FROM jsonb_each(value) fields(key, entry)
    ), '') || '}'
    WHEN 'number' THEN CASE
      WHEN abs((value #>> '{}')::float8) >= 1e21 OR abs((value #>> '{}')::float8) < 1e-6 AND (value #>> '{}')::float8 <> 0
        THEN regexp_replace(((value #>> '{}')::float8)::text, '(e[+-])0+', '\1')
      ELSE trim_scale((((value #>> '{}')::float8)::text)::numeric)::text END
    ELSE value::text END
$canonical$;
CREATE TEMP TABLE order_drift_move ON COMMIT DROP AS
WITH rewritten AS (
  SELECT d."scopeKind", d."scopeKey", d."proposalHash" AS old_hash, m.new_key,
    d."askCount", pg_temp.order_rekey_json(d.difference) AS difference
  FROM "Drift" d JOIN order_scope_move m ON m.old_key = d."scopeKey"
  WHERE d."scopeKind" = 'purchaseEvent'
)
SELECT *, encode(sha256(convert_to(pg_temp.order_rekey_canonical(
  jsonb_build_object('askCount', "askCount", 'difference', difference)
), 'UTF8')), 'hex') AS new_hash
FROM rewritten;
INSERT INTO order_key_move (old_key, new_key)
SELECT DISTINCT old_hash, new_hash FROM order_drift_move WHERE old_hash <> new_hash;
UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
  SELECT DISTINCT pg_temp.order_rekey_text(fact.key) FROM unnest(o."factKeys") AS fact(key) ORDER BY 1)
WHERE o."factKeys" && ARRAY(SELECT old_key FROM order_key_move);
UPDATE "ManualEntry" e SET "factKeys" = ARRAY(
  SELECT DISTINCT pg_temp.order_rekey_text(fact.key) FROM unnest(e."factKeys") AS fact(key) ORDER BY 1)
WHERE e."factKeys" && ARRAY(SELECT old_key FROM order_key_move);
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
UPDATE "EvidenceBinding" b SET "eventKey" = m.new_key FROM order_key_move m WHERE b."eventKey" = m.old_key;
UPDATE "EvidenceBinding" b SET "scopeKey" = m.new_key FROM order_scope_move m
WHERE b."scopeKind" = 'purchaseEvent' AND b."scopeKey" = m.old_key AND m.old_key <> m.new_key;
UPDATE "RecordKey" k SET "scopeKey" = m.new_key,
  "naturalKey" = CASE WHEN k.entity = 'purchase' AND k."naturalKey" IN ('purchase', m.old_key) AND m.mapping_class = 'keyed'
    THEN m.tuple_key ELSE k."naturalKey" END
FROM order_scope_move m
WHERE k."scopeKind" = 'purchaseEvent' AND k."scopeKey" = m.old_key AND m.old_key <> m.new_key;
UPDATE "AskScope" a SET "scopeKey" = m.new_key FROM order_scope_move m
WHERE a."scopeKind" = 'purchaseEvent' AND a."scopeKey" = m.old_key AND m.old_key <> m.new_key;
UPDATE "Drift" d SET "scopeKey" = m.new_key, difference = m.difference, "proposalHash" = m.new_hash
FROM order_drift_move m
WHERE (d."scopeKind", d."scopeKey") = (m."scopeKind", m."scopeKey");
UPDATE "ScopeState" s SET
  "scopeKey" = CASE WHEN s."scopeKind" = 'purchaseEvent' THEN pg_temp.order_rekey_text(s."scopeKey") ELSE s."scopeKey" END,
  "mergedIntoKey" = CASE WHEN s."scopeKind" = 'purchaseEvent' THEN pg_temp.order_rekey_text(s."mergedIntoKey") ELSE s."mergedIntoKey" END,
  "reconciliationBasis" = pg_temp.order_rekey_json(s."reconciliationBasis"),
  inputs = pg_temp.order_rekey_json(s.inputs), gaps = pg_temp.order_rekey_json(s.gaps)
FROM order_state_move m
WHERE (m."scopeKind", m."scopeKey") = (s."scopeKind", s."scopeKey");
UPDATE "ScopeDirty" d SET "scopeKey" = m.new_key, seq = d.seq + 1,
  "claimedSeq" = NULL, "claimToken" = NULL, "claimDeadline" = NULL
FROM order_scope_move m
WHERE d."scopeKind" = 'purchaseEvent' AND d."scopeKey" = m.old_key AND m.old_key <> m.new_key;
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
-- Only an unsettled collision with live work needs the shared scope.
INSERT INTO "ScopeDirty" ("scopeKind","scopeKey",lane,reason,"availableAt")
SELECT 'purchaseEvent', pending.tuple_key, 'money', 'follow-up', now()
FROM (
  SELECT DISTINCT m.tuple_key
  FROM order_scope_move m
  JOIN "SourceOrderObservation" o ON o."factKeys" @> ARRAY[m.new_key]
  WHERE m.mapping_class = 'keyed' AND m.new_key <> m.tuple_key
    AND NOT EXISTS (
      SELECT 1 FROM "EvidenceBinding" b
      WHERE (b."factKind", b."factId") = ('orderObservation', o.id::text)
    )
    AND (EXISTS (
      SELECT 1 FROM "ScopeDirty" d
      WHERE d."scopeKind" = 'purchaseEvent' AND d."scopeKey" = m.new_key
    ) OR EXISTS (
      SELECT 1 FROM "ScopeState" s
      WHERE s."scopeKind" = 'purchaseEvent' AND s."scopeKey" = m.new_key
        AND s."mergedIntoKey" IS NULL AND s.gaps <> '[]'::jsonb
    ))
) pending
ON CONFLICT DO NOTHING;
DROP TABLE order_sweep_step, order_sweep_run, order_drift_move, order_state_move, order_key_move, order_scope_move;
END
$order_move$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_fence_retired_order_scope() RETURNS trigger LANGUAGE plpgsql AS $fence$
BEGIN
  IF NEW."scopeKind" = 'purchaseEvent' AND NEW."scopeKey" ~ '^(payment:source:)?order:[0-9a-f-]{36}:' THEN
    RAISE EXCEPTION 'Retired order scope key' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fence$;--> statement-breakpoint
DROP TABLE IF EXISTS "FactKey";--> statement-breakpoint
DROP TABLE IF EXISTS "KeyRev";--> statement-breakpoint
DROP TABLE IF EXISTS "ScopeDep";--> statement-breakpoint
CREATE INDEX "ManualEntry_factKeys_idx" ON "ManualEntry" USING gin ("factKeys") WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "ScopeState_inputs_idx" ON "ScopeState" USING gin ("inputs" jsonb_path_ops) WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_factKeys_idx" ON "SourceOrderObservation" USING gin ("factKeys") WITH (fastupdate=false);
