-- Drop all 24 surviving archive.* preimage and retired-table copies with
-- explicit owner approval. No live code, views, foreign keys, or skills read
-- them. Drop the archive schema afterward when no objects remain in it.
DROP TABLE IF EXISTS archive."AcceptedHistoryDrift";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."AcceptedHistoryPass";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."AuditLog_authority_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."ConnectionCandidateEvidence";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EmailLinkDecision_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EmailLinkSuggestion_reviewed";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EmailPurchaseDecision";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."EntityExternalId_financial_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."Expense_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."FinancialTransactionAllocation_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."FinancialTransaction_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."LedgerSourceClaim_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."LedgerTransfer_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."MailSuggestion_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."PurchasePaymentEvidence_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."Purchase_dollar_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."RunFinding";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."RunStep_occurrence_cursor_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."SourceOccurrence_convergence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."SourceTransactionRecord_convergence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."SourceTransactionRecord_occurrence_preimage";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."Suggestion_image_description";
--> statement-breakpoint
DROP TABLE IF EXISTS archive."TransactionImportRecord_occurrence_preimage";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_move_order_scope_keys(moves jsonb, deploy boolean) RETURNS void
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
DROP TABLE IF EXISTS archive."VendorOrderRekey";
--> statement-breakpoint
DO $$
BEGIN
  DROP SCHEMA IF EXISTS archive RESTRICT;
EXCEPTION
  WHEN dependent_objects_still_exist THEN
    NULL;
END $$;
