LOCK TABLE "Entity", "ManualEntry", "SourceOrderObservation", "Vendor" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE "AskScope", "Decision", "Drift", "EvidenceBinding", "FactKey", "KeyRev",
  "Purchase", "RecordKey", "Run", "RunStep", "ScopeDep", "ScopeDirty", "ScopeState"
  IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TEMP TABLE order_scope_rekey ON COMMIT DROP AS
WITH RECURSIVE
vendor_lineage(original, survivor, visited, cycle) AS (
  SELECT id, id, ARRAY[id], false FROM "Vendor"
  UNION ALL
  SELECT lineage.original, next.id, lineage.visited || next.id,
    next.id = ANY(lineage.visited)
  FROM vendor_lineage lineage
  JOIN "Entity" entity ON entity.id = lineage.survivor
  JOIN "Vendor" next ON next.id = entity."mergedIntoId"
  WHERE NOT lineage.cycle
),
surviving_vendors AS (
  SELECT l.original, l.survivor
  FROM vendor_lineage l
  JOIN "Entity" entity ON entity.id = l.survivor
  WHERE entity."mergedIntoId" IS NULL AND NOT l.cycle
),
printed_ids AS (
  SELECT o.id, o."emailId", o."ledgerPartyId", o."vendorId", o."orderKey",
    o."sourceKind", o."sourceExternalKey", o."sourceClaimId",
    o.extraction #>> '{candidate,orderId}' printed
  FROM "SourceOrderObservation" o
),
stripped_ids AS (
  SELECT o.*,
    regexp_replace(regexp_replace(o.printed,
      '^\s*(?:[A-Za-z][A-Za-z.]*\s+){0,3}(?:id|no\.?|number|num)\s*[:#]\s*', '', 'i'),
      '^\s*(?:[A-Za-z][A-Za-z.]*\s+){1,3}#\s*', '', 'i') stripped
  FROM printed_ids o
),
capture_keys AS MATERIALIZED (
  SELECT o.id, o."emailId",
    CASE WHEN nullif(o.printed, '') IS NOT NULL
      THEN 'order:' || o."ledgerPartyId" || ':' || o."vendorId" || '/order/' ||
        upper(btrim(regexp_replace(coalesce(nullif(btrim(o.stripped), ''), btrim(o.printed)), '^#+', '')))
      ELSE 'order:' || o."ledgerPartyId" || ':' || o."orderKey" || '/source/' ||
        o."sourceKind" || ':' || coalesce(nullif(o."sourceExternalKey", ''), o."sourceClaimId"::text)
    END AS legacy_key,
    v.survivor,
    nullif(upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(o.printed, '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g'), '^#+', ''), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g') COLLATE "und-x-icu"), '') AS printed_key,
    'order:source:' || o."ledgerPartyId" || ':' || o."orderKey" || '/source/' ||
      o."sourceKind" || ':' || coalesce(nullif(o."sourceExternalKey", ''), o."sourceClaimId"::text) AS occurrence_key
  FROM stripped_ids o
  LEFT JOIN surviving_vendors v ON v.original = o."vendorId"
),
source_keys AS (
  SELECT id, "emailId", legacy_key, survivor, printed_key, occurrence_key FROM capture_keys
  UNION
  SELECT o.id, o."emailId", f.key, o.survivor, o.printed_key, o.occurrence_key
  FROM capture_keys o
  JOIN "FactKey" f ON f."factKind" = 'orderObservation' AND f."factId" = o.id::text
  WHERE f.key ~ '^order:[0-9a-f-]{36}:[0-9a-f-]{36}/(order|receipt)/'
),
event_keys AS (
  SELECT key AS scope_key FROM "FactKey"
  WHERE "factKind" = 'orderObservation' AND key ~ '^order:[0-9a-f-]{36}:'
  UNION SELECT "scopeKey" FROM "ScopeState" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "mergedIntoKey" FROM "ScopeState" WHERE "scopeKind" = 'purchaseEvent'
    AND "mergedIntoKey" IS NOT NULL
  UNION SELECT "scopeKey" FROM "ScopeDirty" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "scopeKey" FROM "ScopeDep" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "scopeKey" FROM "RecordKey" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "scopeKey" FROM "AskScope" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "scopeKey" FROM "Drift" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "scopeKey" FROM "EvidenceBinding" WHERE "scopeKind" = 'purchaseEvent'
  UNION SELECT "eventKey" FROM "EvidenceBinding" WHERE "eventKey" LIKE 'order:%'
  UNION SELECT substr(subject, length('purchaseEvent:') + 1) FROM "Decision"
    WHERE subject LIKE 'purchaseEvent:order:%'
  UNION SELECT payload #>> '{acceptedScope,key}' FROM "ManualEntry"
    WHERE payload #>> '{acceptedScope,kind}' = 'purchaseEvent'
  UNION SELECT payload ->> 'purchaseEvent' FROM "ManualEntry"
    WHERE payload ? 'purchaseEvent'
  UNION SELECT substr(subject, length('drift:purchaseEvent:') + 1)
    FROM "Decision" WHERE subject LIKE 'drift:purchaseEvent:order:%'
  UNION SELECT substr(key, length('scope-decision:purchaseEvent:') + 1)
    FROM "KeyRev" WHERE key LIKE 'scope-decision:purchaseEvent:order:%'
),
scope_sources AS (
  SELECT legacy_key scope_key, id, "emailId", survivor, printed_key, occurrence_key FROM source_keys
  UNION
  SELECT CASE WHEN b.basis = 'baseline' AND b."scopeKind" = 'purchaseEvent'
    THEN b."scopeKey" ELSE b."eventKey" END, c.id, c."emailId", c.survivor, c.printed_key, c.occurrence_key
  FROM "EvidenceBinding" b
  JOIN capture_keys c ON b."factKind" = 'orderObservation' AND b."factId" = c.id::text
),
source_orders AS (
  SELECT scope_key,
    count(DISTINCT (survivor, printed_key)) FILTER (
      WHERE survivor IS NOT NULL AND printed_key IS NOT NULL
    ) AS canonical_count,
    min(survivor::text) FILTER (WHERE printed_key IS NOT NULL) AS vendor_key,
    min(printed_key) FILTER (WHERE survivor IS NOT NULL) AS printed_key,
    bool_or(survivor IS NULL) AS missing_vendor,
    count(DISTINCT occurrence_key) AS occurrences,
    min(occurrence_key) AS occurrence_key,
    count(*) AS matches
  FROM scope_sources
  GROUP BY scope_key
),
classed AS MATERIALIZED (
  SELECT keys.scope_key, orders.vendor_key, orders.printed_key, orders.occurrence_key,
    CASE
      WHEN keys.scope_key ~ '^(work:purchase:)?[0-9a-f-]{36}$' THEN 'manual_or_no_key'
      -- Expense work scopes address the line itself, even when it has a Purchase.
      WHEN expense.id IS NOT NULL THEN 'manual_or_no_key'
      WHEN orders.matches IS NULL OR orders.missing_vendor OR orders.canonical_count > 1
        THEN 'unmappable'
      WHEN orders.canonical_count = 1 THEN 'keyed'
      WHEN keys.scope_key = orders.occurrence_key THEN 'manual_or_no_key'
      WHEN orders.occurrences = 1 THEN 'source_occurrence'
      ELSE 'unmappable'
    END AS mapping_class
  FROM event_keys keys
  LEFT JOIN source_orders orders USING (scope_key)
  LEFT JOIN "Entity" expense ON expense.kind = 'expense' AND expense.id = CASE
    WHEN keys.scope_key ~ '^work:expense:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN substr(keys.scope_key, length('work:expense:') + 1)::uuid
  END
  WHERE keys.scope_key IS NOT NULL AND keys.scope_key NOT LIKE 'payment:%'
)
SELECT scope_key, mapping_class, vendor_key, printed_key,
  CASE
    WHEN mapping_class = 'keyed' THEN 'order:vendor:' || vendor_key || ':' || printed_key
    WHEN mapping_class = 'source_occurrence' THEN occurrence_key
    ELSE scope_key
  END AS order_key
FROM classed;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM order_scope_rekey WHERE mapping_class = 'unmappable') THEN
    RAISE EXCEPTION 'Order identity: an existing scope cannot be mapped';
  END IF;
END $$;
--> statement-breakpoint
-- Keep independent histories in independent occurrence slots. Only the shared
-- tuple can admit a new occurrence. Already-accepted captures keep their bindings.
CREATE TEMP TABLE order_scope_plan ON COMMIT DROP AS
SELECT scope_key AS old_key, order_key AS tuple_key, mapping_class,
  CASE WHEN count(*) OVER (PARTITION BY order_key) > 1
    THEN 'order:occurrence:' || encode(sha256(convert_to(scope_key, 'UTF8')), 'hex')
    ELSE order_key END AS new_key
FROM order_scope_rekey;
CREATE UNIQUE INDEX ON order_scope_plan (old_key);
CREATE UNIQUE INDEX ON order_scope_plan (new_key);
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS archive;
CREATE TABLE archive."VendorOrderRekey" (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "tableName" text NOT NULL,
  preimage jsonb NOT NULL
);
--> statement-breakpoint
CREATE FUNCTION cubby_move_order_scope_keys(moves jsonb, deploy boolean) RETURNS void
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
SELECT d."scopeKind", d."scopeKey" FROM "ScopeDep" d
WHERE d.key = ANY ((SELECT array_agg(old_key ORDER BY old_key) FROM order_key_move)::text[]);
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
IF deploy THEN
INSERT INTO archive."VendorOrderRekey" ("tableName", preimage)
SELECT 'scope-map', to_jsonb(row) FROM order_scope_move row WHERE old_key <> new_key
UNION ALL SELECT 'ScopeState', to_jsonb(s) FROM "ScopeState" s
  JOIN order_state_move m USING ("scopeKind", "scopeKey")
UNION ALL SELECT 'ScopeDep', to_jsonb(d) FROM "ScopeDep" d
  WHERE d.key = ANY ((SELECT array_agg(old_key ORDER BY old_key) FROM order_key_move)::text[])
    OR (d."scopeKind" = 'purchaseEvent' AND
      d."scopeKey" = ANY ((SELECT array_agg(old_key ORDER BY old_key) FROM order_scope_move)::text[]))
UNION ALL SELECT 'ScopeDirty', to_jsonb(d) FROM "ScopeDirty" d
  JOIN order_scope_move m ON m.old_key = d."scopeKey" AND m.old_key <> m.new_key
  WHERE d."scopeKind" = 'purchaseEvent'
UNION ALL SELECT 'RecordKey', to_jsonb(k) FROM "RecordKey" k
  JOIN order_scope_move m ON m.old_key = k."scopeKey" AND m.old_key <> m.new_key
  WHERE k."scopeKind" = 'purchaseEvent'
UNION ALL SELECT 'EvidenceBinding', to_jsonb(b) FROM "EvidenceBinding" b
  LEFT JOIN order_key_move event ON event.old_key = b."eventKey"
  LEFT JOIN order_scope_move owner ON owner.old_key = b."scopeKey" AND owner.old_key <> owner.new_key
    AND b."scopeKind" = 'purchaseEvent'
  WHERE event.old_key IS NOT NULL OR owner.old_key IS NOT NULL
UNION ALL SELECT 'FactKey', to_jsonb(k) FROM "FactKey" k JOIN order_key_move m ON m.old_key = k.key
UNION ALL SELECT 'KeyRev', to_jsonb(r) FROM "KeyRev" r JOIN order_key_move m ON m.old_key = r.key
UNION ALL SELECT 'Decision', to_jsonb(d) FROM "Decision" d
  LEFT JOIN order_key_move subject ON subject.old_key = d.subject
  LEFT JOIN order_key_move other ON other.old_key = d.other
  WHERE subject.old_key IS NOT NULL OR other.old_key IS NOT NULL
UNION ALL SELECT 'AskScope', to_jsonb(a) FROM "AskScope" a
  JOIN order_scope_move m ON m.old_key = a."scopeKey" AND m.old_key <> m.new_key
  WHERE a."scopeKind" = 'purchaseEvent'
UNION ALL SELECT 'Drift', to_jsonb(d) FROM "Drift" d
  JOIN order_scope_move m ON m.old_key = d."scopeKey" AND m.old_key <> m.new_key
  WHERE d."scopeKind" = 'purchaseEvent';
END IF;
UPDATE "ScopeDep" d SET key = m.new_key FROM order_key_move m WHERE d.key = m.old_key;
UPDATE "FactKey" f SET key = m.new_key FROM order_key_move m WHERE f.key = m.old_key;
UPDATE "KeyRev" r SET key = m.new_key FROM order_key_move m WHERE r.key = m.old_key;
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
UPDATE "ScopeDep" d SET "scopeKey" = m.new_key FROM order_scope_move m
WHERE d."scopeKind" = 'purchaseEvent' AND d."scopeKey" = m.old_key AND m.old_key <> m.new_key;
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
  "availableAt" = CASE WHEN deploy
    THEN greatest(d."availableAt", clock_timestamp() + interval '15 minutes') ELSE d."availableAt" END,
  "claimedSeq" = NULL, "claimToken" = CASE WHEN deploy THEN gen_random_uuid() END,
  "claimDeadline" = CASE WHEN deploy THEN clock_timestamp() + interval '15 minutes' END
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
IF deploy THEN
INSERT INTO archive."VendorOrderRekey" ("tableName", preimage)
SELECT 'Run', to_jsonb(r) - 'successor' FROM order_sweep_run r WHERE input IS DISTINCT FROM successor
UNION ALL
SELECT 'RunStep', to_jsonb(s) - 'successor' FROM order_sweep_step s WHERE cursor IS DISTINCT FROM successor;
END IF;
UPDATE "Run" r SET input = move.successor FROM order_sweep_run move
WHERE r.id = move.id AND r.input IS DISTINCT FROM move.successor;
UPDATE "RunStep" s SET cursor = move.successor FROM order_sweep_step move
WHERE s."runId" = move."runId" AND s.key = move.key AND s.cursor IS DISTINCT FROM move.successor;
-- Read the canonical discovery roster while the accepted occurrence keeps its own keys.
INSERT INTO "FactKey" (key, "factKind", "factId", "createdAt")
SELECT DISTINCT m.tuple_key, f."factKind", f."factId", f."createdAt"
FROM order_scope_move m JOIN "FactKey" f ON f.key = m.new_key
WHERE m.mapping_class = 'keyed' AND m.new_key <> m.tuple_key
  AND f."factKind" = 'orderObservation'
ON CONFLICT DO NOTHING;
-- Merchant payment lookups can follow the surviving Vendor while accepted
-- payment scopes retain their independent bank bindings and revision history.
INSERT INTO "FactKey" (key, "factKind", "factId", "createdAt")
SELECT 'payment:order:' || substr(m.tuple_key, length('order:vendor:') + 1),
  f."factKind", f."factId", min(f."createdAt")
FROM order_scope_move m JOIN "FactKey" f ON f.key = m.new_key
WHERE m.mapping_class = 'keyed' AND f."factKind" = 'orderObservation'
GROUP BY m.tuple_key, f."factKind", f."factId"
ON CONFLICT DO NOTHING;
-- Only an unsettled collision with live work needs the shared scope at cutover.
INSERT INTO "ScopeDirty" ("scopeKind","scopeKey",lane,reason,"availableAt","claimToken","claimDeadline")
SELECT 'purchaseEvent', pending.tuple_key, 'money', 'follow-up',
  CASE WHEN deploy THEN clock_timestamp() + interval '15 minutes' ELSE now() END,
  CASE WHEN deploy THEN gen_random_uuid() END,
  CASE WHEN deploy THEN clock_timestamp() + interval '15 minutes' END
FROM (
  SELECT DISTINCT m.tuple_key
  FROM order_scope_move m
  JOIN "FactKey" f ON f.key = m.new_key AND f."factKind" = 'orderObservation'
  WHERE m.mapping_class = 'keyed' AND m.new_key <> m.tuple_key
    AND NOT EXISTS (
      SELECT 1 FROM "EvidenceBinding" b
      WHERE (b."factKind", b."factId") = (f."factKind", f."factId")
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
$order_move$;
--> statement-breakpoint
SELECT cubby_move_order_scope_keys(coalesce(jsonb_agg(to_jsonb(plan)), '[]'::jsonb), true)
FROM (
  SELECT * FROM order_scope_plan
  UNION ALL
  SELECT 'payment:source:' || old_key, 'payment:source:' || tuple_key,
    'payment', 'payment:source:' || new_key
  FROM order_scope_plan WHERE mapping_class = 'source_occurrence'
) plan;
--> statement-breakpoint
-- The old unscoped order locator has no live reader. Keep the immutable
-- observation and its source locator, and move the unused FactKey to history.
CREATE TEMP TABLE retired_order_locators ON COMMIT DROP AS
SELECT f.key, f."factKind", f."factId"
FROM "SourceOrderObservation" o JOIN "FactKey" f
  ON f."factKind" = 'orderObservation' AND f."factId" = o.id::text
  AND f.key = 'order:' || o."orderKey"
WHERE f.key !~ '^order:([0-9a-f-]{36}:|vendor:|source:|occurrence:)';
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "ScopeDep" d JOIN retired_order_locators r ON d.key = r.key
  ) THEN
    RAISE EXCEPTION 'Order identity: a retired locator still has a dependency';
  END IF;
END $$;
WITH retired AS (
  DELETE FROM "FactKey" f USING retired_order_locators r
  WHERE (f.key, f."factKind", f."factId") = (r.key, r."factKind", r."factId")
  RETURNING f.*
)
INSERT INTO archive."VendorOrderRekey" ("tableName", preimage)
SELECT 'FactKey', to_jsonb(retired) FROM retired;
--> statement-breakpoint
CREATE INDEX "Purchase_vendor_order_hash_idx" ON "Purchase" (md5(upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace("orderId", '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g'), '^#+', ''), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g') COLLATE "und-x-icu"))) WHERE "orderId" IS NOT NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE FUNCTION cubby_fence_retired_order_scope() RETURNS trigger LANGUAGE plpgsql AS $fence$
BEGIN
  IF TG_TABLE_NAME = 'FactKey' THEN
    IF NEW.key ~ '^(payment:source:)?order:[0-9a-f-]{36}:' THEN
      RAISE EXCEPTION 'Retired order evidence key' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."scopeKind" = 'purchaseEvent' AND NEW."scopeKey" ~ '^(payment:source:)?order:[0-9a-f-]{36}:' THEN
    RAISE EXCEPTION 'Retired order scope key' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fence$;
--> statement-breakpoint
CREATE TRIGGER "FactKey_retired_order_scope" BEFORE INSERT OR UPDATE ON "FactKey"
FOR EACH ROW EXECUTE FUNCTION cubby_fence_retired_order_scope();
--> statement-breakpoint
CREATE TRIGGER "ScopeDirty_retired_order_scope" BEFORE INSERT OR UPDATE ON "ScopeDirty"
FOR EACH ROW EXECUTE FUNCTION cubby_fence_retired_order_scope();
--> statement-breakpoint
CREATE FUNCTION cubby_normalized_order_id("orderId" text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $order_id$
  SELECT upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace("orderId", '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g'), '^#+', ''), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g') COLLATE "und-x-icu")
$order_id$;
--> statement-breakpoint
CREATE FUNCTION cubby_guard_purchase_order_identity() RETURNS trigger LANGUAGE plpgsql AS $identity$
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
  ) AND NOT EXISTS (
    SELECT FROM "RecordKey" owner JOIN "EvidenceBinding" b
      ON b."factKind" = 'orderObservation' AND b.basis = 'decision'
      AND owner."scopeKey" = 'order:occurrence:' || b."factId" AND b."eventKey" = owner."scopeKey"
    JOIN LATERAL (
      SELECT d.kind, d."actorKind" FROM "Decision" d
      WHERE d.channel = 'assignment' AND d.subject = 'orderObservation:' || b."factId"
        AND d.slot = 'purchaseId'
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) choice ON choice.kind = 'none' AND choice."actorKind" = 'member'
    WHERE owner.entity = 'purchase' AND owner."entityId" = NEW.id
      AND owner."scopeKind" = 'purchaseEvent' AND owner."mergedAt" IS NULL AND owner."rejectedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'This Vendor and printed order ID already have a Purchase'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'Purchase_vendor_order_identity';
  END IF;
  RETURN NEW;
END
$identity$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "Purchase_vendor_order_identity" AFTER INSERT OR UPDATE ON "Purchase"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cubby_guard_purchase_order_identity();
--> statement-breakpoint
-- cubby:late-index-drop
DROP INDEX "Purchase_normalized_order_hash_idx";
--> statement-breakpoint
-- cubby:late-index-drop
DROP INDEX "Purchase_vendorId_orderId_key";
