-- Consolidated through 20261204085120_producer_gap_class. Historical SQL lives in Git.
-- Built from a fresh replay of the retired journal; db:check verifies desired state.
SET LOCAL check_function_bodies = false;

CREATE FUNCTION public.cubby_fence_retired_order_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

CREATE FUNCTION public.cubby_guard_generic_brand() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_TABLE_NAME = 'Vendor' THEN
    IF OLD."systemKey" IS NOT NULL AND (TG_OP = 'DELETE' OR NEW IS DISTINCT FROM OLD) THEN
      RAISE EXCEPTION 'System Generic / Unbranded Brand cannot be changed, deleted or merged';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW."systemKey" IS DISTINCT FROM OLD."systemKey" THEN
      RAISE EXCEPTION 'Vendor system designation cannot be changed';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  -- includes-deleted: system designation forbids these roles even for a tombstoned identity.
  IF EXISTS (SELECT 1 FROM "Vendor" WHERE id = NEW."vendorId" AND "systemKey" = 'generic-unbranded') THEN
    RAISE EXCEPTION 'Generic / Unbranded may only be assigned as a Product Brand';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.cubby_guard_mail_discovery_admission() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  mailbox text;
  resource text;
  old_resource text;
  waiting boolean;
  active_count integer;
  resource_busy boolean;
BEGIN
  waiting := coalesce(NEW.status = 'paused' AND NEW."failureCode" IN ('mail_discovery_queued', 'controlled_mail_queued'), false);
  IF NEW.purpose <> 'mail_discovery' OR (NEW.status <> 'running' AND NOT waiting) THEN RETURN NEW; END IF;
  mailbox := NEW.input->>'mailboxId';
  IF NEW."ledgerPartyId" IS NULL OR mailbox IS NULL OR mailbox = '' THEN
    RAISE EXCEPTION 'Mail discovery requires a member and stable mailbox';
  END IF;
  resource := CASE WHEN NEW.input->'controlled' IS NULL AND NEW.progress->'discoveryScope'->>'kind' = 'query'
    THEN NULLIF(NEW.progress->'discoveryScope'->>'key', '') END;
  IF TG_OP = 'UPDATE' THEN
    old_resource := CASE WHEN OLD.input->'controlled' IS NULL AND OLD.progress->'discoveryScope'->>'kind' = 'query'
      THEN NULLIF(OLD.progress->'discoveryScope'->>'key', '') END;
    IF OLD.purpose = NEW.purpose AND OLD.status = NEW.status
      AND OLD."ledgerPartyId" = NEW."ledgerPartyId" AND OLD.input->>'mailboxId' = mailbox
      AND old_resource IS NOT DISTINCT FROM resource
      AND (NOT waiting OR (OLD."failureCode" = NEW."failureCode"
        AND OLD.progress->>'attempt' IS NOT DISTINCT FROM NEW.progress->>'attempt'
        AND OLD.progress->>'admissionRequestedAt' IS NOT DISTINCT FROM NEW.progress->>'admissionRequestedAt'))
    THEN RETURN NEW; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cubby-mail-discovery:' || NEW."ledgerPartyId"::text || ':' || mailbox, 0));
  -- A changed row version refuses an admission made from an older snapshot.
  -- This write follows the Run lock, matching coverage publication's order.
  INSERT INTO "MailboxCursor" ("ledgerPartyId", provider, "mailboxId", "admissionVersion")
    VALUES (NEW."ledgerPartyId", 'gmail', mailbox, 1)
    ON CONFLICT ("ledgerPartyId", provider, "mailboxId") DO UPDATE
    SET "admissionVersion" = "MailboxCursor"."admissionVersion" + 1;
  IF waiting THEN RETURN NEW; END IF;
  -- includes-deleted: an active legacy writer still occupies capacity until it stops.
  -- The mailbox expression matches "Run_one_active_mail_discovery", so the
  -- count reads index keys instead of detoasting each running Run's input.
  SELECT count(*), coalesce(bool_or(resource IS NULL OR r.input->'controlled' IS NOT NULL OR r.progress->'discoveryScope'->>'kind' IS DISTINCT FROM 'query'
        OR NULLIF(r.progress->'discoveryScope'->>'key', '') IS NULL
        OR r.progress->'discoveryScope'->>'key' = resource), false)
    INTO active_count, resource_busy FROM "Run" r
    WHERE r.id <> NEW.id AND r.purpose = 'mail_discovery' AND r.status = 'running'
      AND r."ledgerPartyId" = NEW."ledgerPartyId" AND COALESCE(r.input->>'mailboxId', '') = mailbox;
  IF active_count >= 4 OR resource_busy THEN
    RAISE EXCEPTION USING ERRCODE = '23505', CONSTRAINT = 'Run_one_active_mail_discovery',
      MESSAGE = 'Mail discovery admission is occupied';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.cubby_guard_purchase_order_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

CREATE FUNCTION public.cubby_move_order_scope_keys(moves jsonb, deploy boolean) RETURNS void
    LANGUAGE plpgsql
    AS $_$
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
$_$;

CREATE FUNCTION public.cubby_normalized_order_id("orderId" text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $_$
  SELECT upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace("orderId", '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g'), '^#+', ''), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g') COLLATE "und-x-icu")
$_$;

CREATE FUNCTION public.name_match_keys(names text[]) RETURNS text[]
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  SELECT coalesce(array_agg(lower(value)), ARRAY[]::text[]) FROM unnest(names) AS n(value)
$$;

CREATE FUNCTION public.search_name_prefixes(names text[]) RETURNS tsvector
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  WITH prefixes AS MATERIALIZED (
    SELECT DISTINCT left(lower(value), 200) AS value
    FROM unnest(names) AS n(value)
    WHERE value IS NOT NULL AND value <> ''
    LIMIT 1025
  )
  SELECT CASE WHEN count(*) > 1024 THEN NULL
    ELSE array_to_tsvector(coalesce(array_agg(value), ARRAY[]::text[])) END
  FROM prefixes
$$;

CREATE FUNCTION public.shipment_carrier_key(code text) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  WITH RECURSIVE identities AS (
    SELECT id, "mergedIntoId" FROM "Entity" WHERE shortcode = code AND kind = 'vendor'
    UNION ALL
    SELECT e.id, e."mergedIntoId" FROM "Entity" e JOIN identities i ON e.id = i."mergedIntoId"
  ) SELECT id::text FROM identities WHERE "mergedIntoId" IS NULL LIMIT 1
$$;

CREATE FUNCTION public.shipment_event_day(event jsonb) RETURNS date
    LANGUAGE plpgsql IMMUTABLE
    AS $_$
BEGIN
  IF event->>'timeBasis' = 'estimate' THEN RETURN NULL; END IF;
  IF event->'time'->>'kind' = 'instant' THEN
    RETURN ((event->'time'->>'value')::timestamptz AT TIME ZONE 'America/Los_Angeles')::date;
  ELSIF event->'time'->>'kind' IN ('date', 'local') AND
      event->'time'->>'value' ~ '^\d{4}-\d{2}-\d{2}($|T)' THEN
    RETURN left(event->'time'->>'value', 10)::date;
  END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN NULL;
END $_$;

CREATE FUNCTION public.shipment_identity_candidates(p_refs jsonb, p_first date, p_last date) RETURNS TABLE(id uuid, shortcode text, purchase_id uuid, first_day date, last_day date, carrier_conflict boolean)
    LANGUAGE sql STABLE
    AS $$
  SELECT s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day,
    bool_or(a->>'carrier' IS NOT NULL AND b->>'carrier' IS NOT NULL AND a->>'carrier' <> b->>'carrier')
      AND NOT coalesce(bool_or(a->>'carrier' = b->>'carrier'), false)
  FROM "Shipment" s
  CROSS JOIN LATERAL shipment_identity_window(s.id) w
  CROSS JOIN LATERAL jsonb_array_elements(shipment_tracking_refs(s.id)) a
  CROSS JOIN jsonb_array_elements(p_refs) b
  WHERE s."deletedAt" IS NULL AND a->>'trackingNumber' = shipment_tracking_key(b->>'trackingNumber')
    AND (p_first IS NULL OR w.first_day IS NULL OR
      (p_first <= w.last_day + 60 AND w.first_day <= p_last + 60))
  GROUP BY s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day
$$;

CREATE FUNCTION public.shipment_identity_check() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE p_id uuid; ids uuid[]; refs jsonb; w record; other record;
BEGIN
  -- Metadata edits and unchanged replays cannot introduce another identity.
  -- Legacy evidence remains correctable without freezing Purchase/purpose/notes.
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'Shipment' THEN
      IF (NEW."carrierId", NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
        IS NOT DISTINCT FROM (OLD."carrierId", OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN RETURN NULL; END IF;
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById") THEN RETURN NULL;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'Shipment' THEN ids := ARRAY[NEW.id];
  ELSIF TG_OP = 'UPDATE' THEN ids := ARRAY[NEW."shipmentId", OLD."shipmentId"];
  ELSIF TG_OP = 'DELETE' THEN ids := ARRAY[OLD."shipmentId"];
  ELSE ids := ARRAY[NEW."shipmentId"]; END IF;
  FOR p_id IN SELECT DISTINCT value FROM unnest(ids) value
  LOOP
    IF NOT EXISTS (SELECT 1 FROM "Shipment" s WHERE s.id = p_id AND s."deletedAt" IS NULL) THEN CONTINUE; END IF;
    refs := shipment_tracking_refs(p_id);
    IF jsonb_array_length(refs) = 0 THEN CONTINUE; END IF;
    SELECT * INTO w FROM shipment_identity_window(p_id);
    IF w.first_day IS NULL OR w.last_day - w.first_day > 60 THEN
      RAISE EXCEPTION 'Shipment tracking identity requires source-event dates within 60 days'
        USING ERRCODE = '23514', CONSTRAINT = 'Shipment_tracking_period_check';
    END IF;
    SELECT * INTO other FROM shipment_identity_candidates(refs, w.first_day, w.last_day)
      WHERE id <> p_id AND NOT carrier_conflict LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Shipment tracking identity conflicts with %; resolve or merge its retained evidence', other.shortcode
        USING ERRCODE = '23505', CONSTRAINT = 'Shipment_tracking_period_unique';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION public.shipment_identity_lock() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0));
  -- Advisory locks alone cannot refresh REPEATABLE READ snapshots. Updating a
  -- shared row forces stale snapshots to abort instead of admitting duplicates.
  IF current_setting('cubby.shipment_identity_locked', true) IS DISTINCT FROM txid_current()::text THEN
    INSERT INTO "ShipmentIdentityLock" (key, revision) VALUES ('tracking', 1)
      ON CONFLICT (key) DO UPDATE SET revision = "ShipmentIdentityLock".revision + 1;
    PERFORM set_config('cubby.shipment_identity_locked', txid_current()::text, true);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.shipment_identity_window(p_id uuid) RETURNS TABLE(first_day date, last_day date)
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce(min(shipment_event_day(o.event)), min(n.day)),
    coalesce(max(shipment_event_day(o.event)), max(n.day))
  FROM "ShipmentObservation" o
  JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
  LEFT JOIN "Email" e ON e.id = c."emailId"
  CROSS JOIN LATERAL (SELECT CASE
    WHEN c.source->>'kind' = 'email' THEN (e."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date
    WHEN c.source->>'kind' = 'sms_export' THEN shipment_event_day(jsonb_build_object('time', c.source->'sentAt'))
    END AS day) n
  WHERE o."shipmentId" = p_id AND o."supersededById" IS NULL
$$;

CREATE FUNCTION public.shipment_tracking_key(value text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $_$
  SELECT regexp_replace(upper(regexp_replace(value, '[[:space:]]', '', 'g')),
    '^420[0-9]{5}(?:[0-9]{4})?(9[1-5](?:[0-9]{18,20}|[0-9]{24}))$', '\1');
$_$;

CREATE FUNCTION public.shipment_tracking_refs(p_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'trackingNumber', shipment_tracking_key(r.number),
    'carrier', shipment_carrier_key(r.carrier))), '[]'::jsonb)
  FROM "Shipment" s LEFT JOIN "Vendor" v ON v.id = s."carrierId"
  CROSS JOIN LATERAL (
    SELECT s."trackingNumber" AS number, v.shortcode AS carrier
    UNION ALL
    SELECT ref->>'trackingNumber', ref->>'carrierId'
    FROM jsonb_array_elements(s."extraTrackingNumbers") ref
  ) r WHERE s.id = p_id AND nullif(regexp_replace(r.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

CREATE TABLE public."AiAnalysis" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityKind" text NOT NULL,
    "entityId" uuid,
    feature text NOT NULL,
    provider text,
    "resultSchemaRevision" integer,
    runtime jsonb,
    model text NOT NULL,
    "promptVersion" text NOT NULL,
    "inputFingerprint" text NOT NULL,
    result jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "AiAnalysis_entityKind_check" CHECK (("entityKind" = ANY (ARRAY['image'::text, 'location'::text, 'product'::text, 'recipe'::text, 'run'::text, 'global'::text]))),
    CONSTRAINT "AiAnalysis_global_check" CHECK ((("entityKind" = 'global'::text) = ("entityId" IS NULL)))
);

CREATE TABLE public."AiUsage" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    feature text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    operation text NOT NULL,
    "runId" uuid,
    "jobKind" text,
    "jobId" text,
    "inputTokens" integer,
    "outputTokens" integer,
    "cacheReadTokens" integer,
    "cacheWriteTokens" integer,
    attempt integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'succeeded'::text NOT NULL,
    "gatewayLogId" text,
    "durationMs" integer NOT NULL,
    "cacheStatus" text,
    "applicationCacheStatus" text,
    "entityId" uuid,
    "entityKind" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    transport text DEFAULT 'unknown'::text NOT NULL,
    "standardCost" double precision,
    "chargedCost" double precision,
    "costEvidence" jsonb,
    failure text,
    CONSTRAINT "AiUsage_transport_check" CHECK ((transport = ANY (ARRAY['gateway'::text, 'chatgpt'::text, 'direct'::text, 'cache'::text, 'unknown'::text])))
);

CREATE TABLE public."Answer" (
    "inputHash" text NOT NULL,
    feature text NOT NULL,
    producer text NOT NULL,
    "promptVersion" text NOT NULL,
    output jsonb NOT NULL,
    model text,
    tier text,
    "costMicros" bigint,
    raw text,
    "askId" uuid,
    "runId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "claimToken" uuid,
    executor text,
    CONSTRAINT "Answer_producer_check" CHECK ((producer = ANY (ARRAY['model'::text, 'embedding'::text, 'image'::text, 'source'::text]))),
    CONSTRAINT "Answer_raw_size_check" CHECK (((raw IS NULL) OR (octet_length(raw) <= 262144)))
);

CREATE TABLE public."AppSettings" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    metadata jsonb,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."Ask" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "inputHash" text NOT NULL,
    feature text NOT NULL,
    producer text NOT NULL,
    "promptVersion" text NOT NULL,
    input jsonb NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    "claimToken" uuid,
    "claimDeadline" timestamp without time zone,
    attempts integer DEFAULT 0 NOT NULL,
    "availableAt" timestamp without time zone DEFAULT now() NOT NULL,
    "waitCause" text,
    "lastError" text,
    "maxAttempts" integer DEFAULT 3 NOT NULL,
    "cancelledAt" timestamp without time zone,
    "sentAt" timestamp without time zone,
    "answeredAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "claimPartition" text,
    executor text,
    hosted boolean DEFAULT false NOT NULL,
    "wakeVersion" integer DEFAULT 0 NOT NULL,
    "includedRoute" text,
    "admittedAt" timestamp(3) without time zone,
    CONSTRAINT "Ask_attempts_check" CHECK (((attempts >= 0) AND ("maxAttempts" > 0))),
    CONSTRAINT "Ask_producer_check" CHECK ((producer = ANY (ARRAY['model'::text, 'embedding'::text, 'image'::text, 'source'::text]))),
    CONSTRAINT "Ask_state_check" CHECK ((state = ANY (ARRAY['queued'::text, 'sent'::text, 'answered'::text, 'unknown'::text]))),
    CONSTRAINT "Ask_waitCause_check" CHECK ((("waitCause" IS NULL) OR ("waitCause" = ANY (ARRAY['funding'::text, 'provider_capacity'::text, 'in_flight'::text, 'configuration'::text, 'rendition'::text, 'sweep_turn'::text, 'rate_limit'::text, 'device'::text]))))
);

CREATE TABLE public."AskScope" (
    "askId" uuid NOT NULL,
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    "runId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    receipt jsonb,
    sequence integer,
    "cancelledAt" timestamp without time zone,
    CONSTRAINT "AskScope_retired_pass_check" CHECK ((("scopeKind" <> 'pass'::text) OR (NOT starts_with("scopeKey", 'purchase.dispatch:'::text))))
);

CREATE TABLE public."AuditLog" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    action text NOT NULL,
    changes jsonb,
    "userId" text NOT NULL,
    channel text DEFAULT 'web'::text NOT NULL,
    "oauthClientId" text,
    "deviceId" uuid,
    "runId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    provenance jsonb,
    CONSTRAINT "AuditLog_channel_check" CHECK ((channel = ANY (ARRAY['web'::text, 'api'::text, 'mcp'::text, 'caldav'::text, 'system'::text])))
);

CREATE TABLE public."Cookbook" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    author text[] DEFAULT '{}'::text[] NOT NULL,
    subjects text[] DEFAULT '{}'::text[] NOT NULL,
    "sourceLabel" text NOT NULL,
    "rawJson" jsonb NOT NULL,
    report jsonb,
    "productId" uuid,
    "importedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."DataException" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    "check" text NOT NULL,
    reason text NOT NULL,
    note text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."Decision" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    channel text NOT NULL,
    subject text NOT NULL,
    slot text NOT NULL,
    field text,
    kind text NOT NULL,
    value jsonb,
    other text,
    "actorKind" text NOT NULL,
    "actorId" text,
    "proposalHash" text,
    at timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "Decision_actorKind_check" CHECK (("actorKind" = ANY (ARRAY['member'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT "Decision_channel_check" CHECK ((channel = ANY (ARRAY['assignment'::text, 'veto'::text, 'identity'::text, 'rejection'::text]))),
    CONSTRAINT "Decision_kind_check" CHECK ((kind = ANY (ARRAY['set'::text, 'none'::text, 'release'::text, 'veto'::text, 'same'::text, 'distinct'::text, 'reject'::text])))
);

CREATE TABLE public."Device" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "installationId" text NOT NULL,
    name text NOT NULL,
    platform text NOT NULL,
    "appVersion" text,
    "osVersion" text,
    "lastSeenAt" timestamp without time zone,
    "automaticWork" boolean DEFAULT true NOT NULL,
    "remotePaused" boolean DEFAULT false NOT NULL,
    "ledgerPartyId" uuid,
    "productId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "appleIntelligenceAvailable" boolean,
    "backgroundAlerts" boolean DEFAULT false NOT NULL,
    "pushRegistration" jsonb,
    "pushLastError" text,
    CONSTRAINT "Device_platform_check" CHECK ((platform = ANY (ARRAY['ios'::text, 'macos'::text])))
);

CREATE TABLE public."DeviceAlertDelivery" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "deviceId" uuid NOT NULL,
    "auditId" uuid NOT NULL,
    "creationKey" text NOT NULL,
    registration uuid NOT NULL,
    "batchId" uuid,
    "claimToken" uuid,
    "availableAt" timestamp without time zone DEFAULT now() NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "acceptedAt" timestamp without time zone,
    "lastError" text
);

CREATE TABLE public."Drift" (
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    version integer NOT NULL,
    rules text NOT NULL,
    "proposalHash" text NOT NULL,
    "inputsHash" text NOT NULL,
    difference jsonb NOT NULL,
    "askCount" integer DEFAULT 0 NOT NULL,
    "estimatedCostMicros" bigint,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."Email" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    provider text DEFAULT 'gmail'::text NOT NULL,
    "mailboxId" text NOT NULL,
    "messageId" text NOT NULL,
    checksum text NOT NULL,
    classification text,
    "classificationVersion" text,
    status text NOT NULL,
    "orderMailId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "runId" uuid,
    "classificationStage" text,
    "classificationReason" text,
    shortcode text NOT NULL,
    sender text,
    subject text,
    "receivedAt" timestamp without time zone,
    "threadId" text,
    "historyId" text,
    "deletedAt" timestamp without time zone,
    "executionPolicy" text,
    "searchOrigin" text,
    "searchExpiresAt" timestamp without time zone,
    "contentClearedAt" timestamp without time zone,
    "orderKeys" jsonb,
    "trackingKeys" jsonb,
    "mailKeysChecksum" text,
    "importAttempts" jsonb,
    CONSTRAINT "Email_classification_check" CHECK ((classification = ANY (ARRAY['related'::text, 'unrelated'::text, 'uncertain'::text]))),
    CONSTRAINT "Email_classification_stage_check" CHECK ((("classificationStage" IS NULL) OR ("classificationStage" = ANY (ARRAY['rule'::text, 'decision'::text, 'model'::text, 'resolution'::text])))),
    CONSTRAINT "Email_executionPolicy_check" CHECK ((("executionPolicy" IS NULL) OR ("executionPolicy" = ANY (ARRAY['classification_only'::text, 'import'::text])))),
    CONSTRAINT "Email_searchOrigin_check" CHECK ((("searchOrigin" IS NULL) OR ("searchOrigin" = ANY (ARRAY['member_search'::text, 'discovery'::text])))),
    CONSTRAINT "Email_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'researching'::text, 'completed'::text, 'unsettled'::text, 'deleted'::text, 'excluded'::text])))
);

CREATE TABLE public."EmailCandidateObservation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "emailId" uuid NOT NULL,
    "runId" uuid,
    preview jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."EmailClassificationObservation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "emailId" uuid NOT NULL,
    "runId" uuid,
    checksum text,
    classification text NOT NULL,
    stage text,
    reason text,
    "classificationVersion" text,
    model text,
    "usageId" uuid,
    conflict jsonb,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "promptVersion" text,
    operation text,
    provenance jsonb,
    "evaluationId" uuid,
    application text DEFAULT 'observed'::text NOT NULL,
    publication jsonb,
    CONSTRAINT "EmailClassificationObservation_application_check" CHECK ((application = ANY (ARRAY['observed'::text, 'applied'::text, 'unverified'::text]))),
    CONSTRAINT "EmailClassificationObservation_classification_check" CHECK ((classification = ANY (ARRAY['related'::text, 'unrelated'::text, 'uncertain'::text]))),
    CONSTRAINT "EmailClassificationObservation_operation_check" CHECK ((operation = ANY (ARRAY['mailbox-triage'::text, 'mailbox-relevance'::text]))),
    CONSTRAINT "EmailClassificationObservation_stage_check" CHECK ((stage = ANY (ARRAY['rule'::text, 'decision'::text, 'model'::text, 'resolution'::text])))
);

CREATE TABLE public."EmailFinancialAssociation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "emailId" uuid NOT NULL,
    "evidenceChecksum" text NOT NULL,
    "transactionId" uuid NOT NULL,
    "reviewedAccountId" uuid NOT NULL,
    "sourceAccountLabel" text NOT NULL,
    "reviewReason" text NOT NULL,
    "decidedByUserId" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "EmailFinancialAssociation_evidenceChecksum_check" CHECK ((length(btrim("evidenceChecksum")) > 0)),
    CONSTRAINT "EmailFinancialAssociation_reviewReason_check" CHECK ((length(btrim("reviewReason")) > 0)),
    CONSTRAINT "EmailFinancialAssociation_sourceAccountLabel_check" CHECK ((length(btrim("sourceAccountLabel")) > 0))
);

CREATE TABLE public."EmailReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'email'::text NOT NULL,
    "relationshipFacts" jsonb,
    "relationshipFactsDecision" jsonb,
    "relationshipFactsComputedAt" timestamp without time zone,
    "relationshipFactsSort" text
);

CREATE TABLE public."EmailRetrievalFailure" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "emailId" uuid NOT NULL,
    "runId" uuid,
    "httpStatus" integer,
    error text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "EmailRetrievalFailure_httpStatus_check" CHECK ((("httpStatus" >= 100) AND ("httpStatus" <= 599)))
);

CREATE TABLE public."EmailReview" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    family text NOT NULL,
    "subjectId" uuid NOT NULL,
    "emailId" uuid,
    "originalId" uuid,
    checksum text,
    classification text,
    "operationId" text NOT NULL,
    verdict text NOT NULL,
    correction jsonb NOT NULL,
    reason text,
    evidence jsonb,
    intent text NOT NULL,
    authority text NOT NULL,
    "actorUserId" text,
    subject jsonb NOT NULL,
    receipt jsonb,
    metadata jsonb,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "EmailReview_authority_check" CHECK ((authority = ANY (ARRAY['member'::text, 'automatic'::text, 'unknown'::text, 'system'::text]))),
    CONSTRAINT "EmailReview_classification_check" CHECK ((classification = ANY (ARRAY['related'::text, 'unrelated'::text, 'uncertain'::text]))),
    CONSTRAINT "EmailReview_family_check" CHECK ((family = ANY (ARRAY['email_relevance'::text, 'email_link'::text, 'mail_import_outcome'::text, 'recommendation'::text]))),
    CONSTRAINT "EmailReview_verdict_check" CHECK ((verdict = ANY (ARRAY['correct'::text, 'wrong'::text, 'uncertain'::text, 'dismissed'::text, 'ungraded'::text])))
);

CREATE TABLE public."Entity" (
    id uuid NOT NULL,
    kind text NOT NULL,
    shortcode text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "mergedIntoId" uuid,
    CONSTRAINT "Entity_kind_check" CHECK ((kind = ANY (ARRAY['product'::text, 'recipe'::text, 'ingredient'::text, 'cookbook'::text, 'location'::text, 'inventory'::text, 'meal'::text, 'ledgerParty'::text, 'ledgerTransfer'::text, 'project'::text, 'task'::text, 'vendor'::text, 'purchase'::text, 'financialAccount'::text, 'financialTransaction'::text, 'expense'::text, 'image'::text, 'planting'::text, 'gardenEntry'::text, 'vendorAccount'::text, 'productCategory'::text, 'run'::text, 'device'::text, 'plant'::text, 'spendingCategory'::text, 'email'::text, 'imageJob'::text, 'sourceTransactionRecord'::text, 'transactionImport'::text, 'shipment'::text, 'sourceOccurrence'::text]))),
    CONSTRAINT "Entity_live_has_shortcode_check" CHECK ((("deletedAt" IS NOT NULL) OR (shortcode IS NOT NULL))),
    CONSTRAINT "Entity_merge_not_self_check" CHECK ((("mergedIntoId" IS NULL) OR ("mergedIntoId" <> id))),
    CONSTRAINT "Entity_merged_is_deleted_check" CHECK ((("mergedIntoId" IS NULL) OR ("deletedAt" IS NOT NULL))),
    CONSTRAINT "Entity_shortcode_prefix_check" CHECK (((shortcode IS NULL) OR
CASE kind
    WHEN 'product'::text THEN (shortcode ~~ 'PRD-%'::text)
    WHEN 'recipe'::text THEN (shortcode ~~ 'RCP-%'::text)
    WHEN 'ingredient'::text THEN (shortcode ~~ 'ING-%'::text)
    WHEN 'cookbook'::text THEN (shortcode ~~ 'CKB-%'::text)
    WHEN 'location'::text THEN (shortcode ~~ 'LOC-%'::text)
    WHEN 'inventory'::text THEN (shortcode ~~ 'INV-%'::text)
    WHEN 'meal'::text THEN (shortcode ~~ 'MEL-%'::text)
    WHEN 'ledgerParty'::text THEN (shortcode ~~ 'LPY-%'::text)
    WHEN 'ledgerTransfer'::text THEN (shortcode ~~ 'LTR-%'::text)
    WHEN 'project'::text THEN (shortcode ~~ 'PRJ-%'::text)
    WHEN 'task'::text THEN (shortcode ~~ 'TSK-%'::text)
    WHEN 'vendor'::text THEN (shortcode ~~ 'VEN-%'::text)
    WHEN 'purchase'::text THEN (shortcode ~~ 'PUR-%'::text)
    WHEN 'financialAccount'::text THEN (shortcode ~~ 'FAC-%'::text)
    WHEN 'financialTransaction'::text THEN (shortcode ~~ 'FTX-%'::text)
    WHEN 'expense'::text THEN (shortcode ~~ 'EXP-%'::text)
    WHEN 'image'::text THEN (shortcode ~~ 'IMG-%'::text)
    WHEN 'planting'::text THEN (shortcode ~~ 'PLT-%'::text)
    WHEN 'gardenEntry'::text THEN (shortcode ~~ 'GDE-%'::text)
    WHEN 'vendorAccount'::text THEN (shortcode ~~ 'VACCT-%'::text)
    WHEN 'productCategory'::text THEN (shortcode ~~ 'CAT-%'::text)
    WHEN 'run'::text THEN (shortcode ~~ 'RUN-%'::text)
    WHEN 'device'::text THEN (shortcode ~~ 'DEV-%'::text)
    WHEN 'plant'::text THEN (shortcode ~~ 'PLANT-%'::text)
    WHEN 'spendingCategory'::text THEN (shortcode ~~ 'SPC-%'::text)
    WHEN 'email'::text THEN (shortcode ~~ 'EML-%'::text)
    WHEN 'imageJob'::text THEN (shortcode ~~ 'IPR-%'::text)
    WHEN 'sourceTransactionRecord'::text THEN (shortcode ~~ 'STR-%'::text)
    WHEN 'transactionImport'::text THEN (shortcode ~~ 'TIM-%'::text)
    WHEN 'shipment'::text THEN (shortcode ~~ 'SHIP-%'::text)
    WHEN 'sourceOccurrence'::text THEN (shortcode ~~ 'SOC-%'::text)
    ELSE false
END))
);

CREATE TABLE public."EntityAttachment" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    "imageId" uuid NOT NULL,
    role text DEFAULT 'attachment'::text NOT NULL,
    "sortOrder" integer DEFAULT 0 NOT NULL,
    purpose text,
    "documentKind" text,
    "idempotencyKey" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "EntityAttachment_documentKind_kind_check" CHECK ((("documentKind" IS NULL) OR ("entityKind" = 'purchase'::text))),
    CONSTRAINT "EntityAttachment_purpose_check" CHECK (((purpose IS NULL) OR (purpose = ANY (ARRAY['item'::text, 'label'::text])))),
    CONSTRAINT "EntityAttachment_purpose_kind_check" CHECK (((purpose IS NOT NULL) = ("entityKind" = 'product'::text))),
    CONSTRAINT "EntityAttachment_role_check" CHECK ((role = ANY (ARRAY['attachment'::text, 'cover'::text, 'logo'::text])))
);

CREATE TABLE public."EntityEmbedding" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    "embeddingText" text NOT NULL,
    "embeddingHash" text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    dimensions integer NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "artifactState" text DEFAULT 'prepared'::text NOT NULL,
    "artifactHash" text,
    "vectorHash" text,
    "submissionId" text,
    "observedAt" timestamp without time zone,
    "indexedAt" timestamp without time zone,
    "deletionId" text
);

CREATE TABLE public."EntityExternalId" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    source text NOT NULL,
    kind text NOT NULL,
    "externalId" text NOT NULL,
    url text,
    "isPrimary" boolean,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "EntityExternalId_gtin_check" CHECK (((kind <> 'gtin_14'::text) OR ("externalId" ~ '^[0-9]{14}$'::text))),
    CONSTRAINT "EntityExternalId_kind_check" CHECK (("entityKind", "kind") IN (
        ('product', 'asin'),
        ('product', 'retailer_sku'),
        ('product', 'internet_number'),
        ('product', 'item_number'),
        ('product', 'catalog_number'),
        ('product', 'manufacturer_part'),
        ('product', 'gtin_14'),
        ('project', 'folder')
    )),
    CONSTRAINT "EntityExternalId_primary_check" CHECK (
CASE
    WHEN (kind = ANY (ARRAY['asin'::text, 'retailer_sku'::text, 'internet_number'::text, 'item_number'::text, 'catalog_number'::text, 'manufacturer_part'::text, 'gtin_14'::text, 'folder'::text])) THEN ("isPrimary" IS NOT NULL)
    ELSE ("isPrimary" IS NULL)
END)
);

CREATE TABLE public."EntityLink" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    "fromEntityId" uuid NOT NULL,
    "fromKind" text NOT NULL,
    "toEntityId" uuid NOT NULL,
    "toKind" text NOT NULL,
    quantity integer,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "acquisitionConfirmed" boolean DEFAULT false NOT NULL,
    CONSTRAINT "EntityLink_acquisition_confirmed_check" CHECK (((NOT "acquisitionConfirmed") OR (kind = 'purchaseProduct'::text))),
    CONSTRAINT "EntityLink_kind_check" CHECK (("kind", "fromKind", "toKind") IN (
        ('purchaseProduct', 'purchase', 'product'),
        ('purchasePaymentAccount', 'purchase', 'financialAccount'),
        ('projectTool', 'project', 'product'),
        ('gardenEntryPlanting', 'gardenEntry', 'planting'),
        ('productComponent', 'product', 'product'),
        ('taskDependency', 'task', 'task'),
        ('projectDependency', 'project', 'project')
    )),
    CONSTRAINT "EntityLink_no_self_check" CHECK (((kind <> ALL (ARRAY['productComponent'::text, 'taskDependency'::text, 'projectDependency'::text])) OR ("fromEntityId" <> "toEntityId"))),
    CONSTRAINT "EntityLink_quantity_check" CHECK (
CASE
    WHEN (kind = 'productComponent'::text) THEN ((quantity IS NOT NULL) AND (quantity >= 1))
    ELSE (quantity IS NULL)
END)
);

CREATE TABLE public."EvidenceBinding" (
    "factKind" text NOT NULL,
    "factId" text NOT NULL,
    basis text NOT NULL,
    "eventKey" text NOT NULL,
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "EvidenceBinding_basis_check" CHECK ((basis = ANY (ARRAY['decision'::text, 'baseline'::text, 'proven'::text])))
);

CREATE TABLE public."Expense" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    "costMinor" bigint,
    date date,
    "lineKind" text DEFAULT 'unclassified'::text NOT NULL,
    "lineBasis" text DEFAULT 'item_line'::text NOT NULL,
    "costType" text NOT NULL,
    trade text,
    url text,
    notes text,
    future boolean DEFAULT false NOT NULL,
    "projectId" uuid,
    "productId" uuid,
    "productQuantity" double precision,
    "purchaseId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "spendingCategoryId" uuid,
    "economicRole" text DEFAULT 'vendor'::text NOT NULL,
    "bookingTransactionCode" text,
    CONSTRAINT "Expense_classification_lineBasis_productId_check" CHECK ((("lineBasis" <> 'allocation'::text) OR ("productId" IS NULL))),
    CONSTRAINT "Expense_classification_lineKind_productId_check" CHECK ((("lineKind" <> ALL (ARRAY['unclassified'::text, 'tax'::text, 'shipping'::text, 'discount'::text, 'fee'::text, 'tip'::text, 'other_adjustment'::text])) OR ("productId" IS NULL))),
    CONSTRAINT "Expense_classification_lineKind_projectId_check" CHECK ((("lineKind" <> ALL (ARRAY['unclassified'::text, 'tax'::text, 'shipping'::text, 'discount'::text, 'fee'::text, 'tip'::text, 'other_adjustment'::text])) OR ("projectId" IS NULL))),
    CONSTRAINT "Expense_classification_lineKind_spendingCategoryId_check" CHECK ((("lineKind" <> ALL (ARRAY['unclassified'::text, 'tax'::text, 'shipping'::text, 'discount'::text, 'fee'::text, 'tip'::text, 'other_adjustment'::text])) OR ("spendingCategoryId" IS NULL))),
    CONSTRAINT "Expense_cost_minor_range_check" CHECK ((("costMinor" IS NULL) OR (abs("costMinor") <= '100000000000000'::bigint))),
    CONSTRAINT "Expense_date_cost_check" CHECK (((date IS NOT NULL) OR ("costMinor" IS NULL) OR ("costMinor" = 0))),
    CONSTRAINT "Expense_lineKind_productId_check" CHECK ((("lineKind" = 'principal'::text) OR ("productId" IS NULL))),
    CONSTRAINT "Expense_live_charge_assignment_check" CHECK ((("deletedAt" IS NOT NULL) OR ("lineKind" = ANY (ARRAY['principal'::text, 'unclassified'::text])) OR (("projectId" IS NULL) AND ("purchaseId" IS NOT NULL)))),
    CONSTRAINT "Expense_productQuantity_check" CHECK ((("productQuantity" IS NULL) OR (("productId" IS NOT NULL) AND (("productQuantity" <> (0)::double precision) OR (("costMinor" IS NOT NULL) AND ("costMinor" < 0))))))
);

CREATE TABLE public."ExpenseAttribution" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "expenseId" uuid NOT NULL,
    role text NOT NULL,
    "ledgerPartyId" uuid,
    weight bigint NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "ExpenseAttribution_role_check" CHECK ((role = ANY (ARRAY['beneficiary'::text, 'funder'::text]))),
    CONSTRAINT "ExpenseAttribution_weight_check" CHECK (((weight > 0) AND (weight <= '9007199254740991'::bigint)))
);

CREATE TABLE public."ExpenseReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'expense'::text NOT NULL,
    "beneficiaryResult" jsonb,
    "beneficiaryResultDecision" jsonb,
    "beneficiaryResultComputedAt" timestamp without time zone,
    "beneficiaryResultSort" text
);

CREATE TABLE public."ExternalSource" (
    slug text NOT NULL,
    label text NOT NULL,
    "vendorId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    issuer boolean DEFAULT false NOT NULL,
    CONSTRAINT "ExternalSource_slug_check" CHECK ((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text))
);

CREATE TABLE public."FactKey" (
    key text NOT NULL,
    "factKind" text NOT NULL,
    "factId" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."FinancialAccount" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    identity jsonb NOT NULL,
    "sourceAliases" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "cardNumbers" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "providerVendorId" uuid,
    "ledgerPartyId" uuid,
    "inventoryOwnerDefaultEnabled" boolean DEFAULT false NOT NULL,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "primaryCardholderId" uuid,
    "authorizedUsers" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "fundingPeriods" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "primaryCardholderMode" text DEFAULT 'inherit'::text NOT NULL,
    CONSTRAINT "FinancialAccount_provider_non_cash_check" CHECK ((("providerVendorId" IS NULL) OR ((identity ->> 'kind'::text) <> 'cash'::text)))
);

CREATE TABLE public."FinancialEvidenceAlias" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source text NOT NULL,
    kind text NOT NULL,
    value text NOT NULL,
    "observationId" uuid,
    "occurrenceId" uuid,
    "historicalTransactionId" uuid,
    "provenanceKey" text NOT NULL,
    provenance jsonb NOT NULL,
    "scopeEvidence" jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."FinancialTransaction" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "accountId" uuid NOT NULL,
    "ledgerTransferId" uuid,
    kind text NOT NULL,
    status text NOT NULL,
    "amountMinor" bigint NOT NULL,
    "transactionDate" date,
    "postedDate" date,
    merchant text,
    "rawDescription" text,
    "sourceCategory" text,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "spendingCategoryId" uuid,
    "itemizationExpectation" text,
    "bookingDecisionFingerprint" text,
    "bookingExpenseFingerprint" text,
    "bookingCorrectionReceipt" jsonb,
    CONSTRAINT "FinancialTransaction_amount_minor_range_check" CHECK ((("amountMinor" <> 0) AND (abs("amountMinor") <= '100000000000000'::bigint))),
    CONSTRAINT "FinancialTransaction_posted_date_check" CHECK (((status <> 'posted'::text) OR (COALESCE("transactionDate", "postedDate") IS NOT NULL)))
);

CREATE TABLE public."FinancialTransactionAllocation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "transactionId" uuid NOT NULL,
    "purchaseId" uuid NOT NULL,
    "amountMinor" bigint NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "confirmsMerchant" boolean DEFAULT false NOT NULL,
    CONSTRAINT "FinancialTransactionAllocation_amount_minor_range_check" CHECK ((("amountMinor" <> 0) AND (abs("amountMinor") <= '100000000000000'::bigint)))
);

CREATE TABLE public."GardenEntry" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "locationId" uuid NOT NULL,
    kind text DEFAULT 'note'::text NOT NULL,
    "observedOn" date NOT NULL,
    notes text,
    "harvestAmount" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."Image" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    key text NOT NULL,
    filename text NOT NULL,
    size integer NOT NULL,
    "contentType" text NOT NULL,
    status text DEFAULT 'PENDING'::text NOT NULL,
    width integer,
    height integer,
    "perceptualHash" text,
    "sourceFingerprint" jsonb,
    "detectedContentType" text,
    sha256 text,
    "renderStatus" text,
    "storageStatus" text,
    source text DEFAULT 'unknown'::text NOT NULL,
    "sourcePageUrl" text,
    "sourceAssetUrl" text,
    "sourceName" text,
    "useOriginal" boolean DEFAULT false NOT NULL,
    "verifiedAt" timestamp without time zone,
    "capturedAt" timestamp without time zone,
    "capturedAtOffsetMinutes" integer,
    "captureLocation" jsonb,
    "capturePlaceName" text,
    "captureDeviceLabel" text,
    "capturedByPartyId" uuid,
    "captureAttribution" text DEFAULT 'none'::text NOT NULL,
    "provenanceEvidence" jsonb,
    "metadataRevision" integer,
    "embeddedMetadata" jsonb,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "sourceEvidence" jsonb,
    "metadataOutcome" text,
    "metadataError" text,
    "confirmedDescription" text,
    "descriptionContentHash" text,
    "descriptionConfirmedAt" timestamp without time zone,
    "descriptionConfirmationOwner" jsonb,
    CONSTRAINT "Image_metadataOutcome_check" CHECK (("metadataOutcome" = ANY (ARRAY['original_missing'::text, 'extraction_failed'::text]))),
    CONSTRAINT "Image_perceptualHash_format_check" CHECK ((("perceptualHash" IS NULL) OR ("perceptualHash" ~ '^[0-9a-f]{16}$'::text))),
    CONSTRAINT "Image_renderStatus_check" CHECK (("renderStatus" = ANY (ARRAY['unverified'::text, 'verified'::text, 'failed'::text]))),
    CONSTRAINT "Image_status_check" CHECK ((status = ANY (ARRAY['PENDING'::text, 'UPLOADED'::text, 'FAILED'::text]))),
    CONSTRAINT "Image_storageStatus_check" CHECK (("storageStatus" = ANY (ARRAY['unverified'::text, 'available'::text, 'missing'::text, 'metadata_mismatch'::text])))
);

CREATE TABLE public."ImageDerivative" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "imageId" uuid NOT NULL,
    purpose text NOT NULL,
    status text NOT NULL,
    key text NOT NULL,
    "sourceContentHash" text NOT NULL,
    "processorRevision" integer NOT NULL,
    "contentType" text,
    sha256 text,
    width integer,
    height integer,
    "failureReason" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "ImageDerivative_purpose_check" CHECK ((purpose = 'transparent'::text)),
    CONSTRAINT "ImageDerivative_ready_metadata_check" CHECK (((status <> 'ready'::text) OR (("contentType" IS NOT NULL) AND ("contentType" = 'image/png'::text) AND (sha256 IS NOT NULL) AND (width IS NOT NULL) AND (width > 0) AND (height IS NOT NULL) AND (height > 0)))),
    CONSTRAINT "ImageDerivative_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'ready'::text, 'skipped'::text, 'failed'::text, 'abandoned'::text])))
);

CREATE TABLE public."ImageEvidence" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    "inputHash" text NOT NULL,
    kind text NOT NULL,
    value jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ImageProcessingEvent" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "jobId" uuid NOT NULL,
    "eventKey" text NOT NULL,
    attempt integer,
    event text NOT NULL,
    level text DEFAULT 'info'::text NOT NULL,
    source text DEFAULT 'server'::text NOT NULL,
    details jsonb,
    "occurredAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ImageProcessingJob" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "imageId" uuid NOT NULL,
    "derivativeId" uuid,
    kind text NOT NULL,
    state text NOT NULL,
    "sourceContentHash" text NOT NULL,
    "processorRevision" integer NOT NULL,
    "submissionId" uuid,
    "runId" uuid,
    "attemptId" uuid,
    attempts integer DEFAULT 0 NOT NULL,
    "dispatchedAt" timestamp without time zone,
    "completedAt" timestamp without time zone,
    "lastError" text,
    runtime jsonb,
    result jsonb,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    shortcode text NOT NULL,
    "deletedAt" timestamp without time zone,
    lane text NOT NULL,
    "runAt" timestamp without time zone DEFAULT now() NOT NULL,
    "leaseUntil" timestamp without time zone,
    failures integer DEFAULT 0 NOT NULL,
    "waitReason" text,
    "askId" uuid,
    "supersededAt" timestamp without time zone,
    CONSTRAINT "ImageProcessingJob_attempts_check" CHECK ((attempts >= 0)),
    CONSTRAINT "ImageProcessingJob_failures_check" CHECK ((failures >= 0)),
    CONSTRAINT "ImageProcessingJob_kind_check" CHECK ((kind = ANY (ARRAY['subject_lift'::text, 'describe_image'::text, 'identify_image'::text]))),
    CONSTRAINT "ImageProcessingJob_lane_check" CHECK ((lane = ANY (ARRAY['cloud'::text, 'device'::text]))),
    CONSTRAINT "ImageProcessingJob_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'waiting_for_device'::text, 'leased'::text, 'ready'::text, 'skipped'::text, 'failed'::text]))),
    CONSTRAINT "ImageProcessingJob_waitReason_check" CHECK (("waitReason" = ANY (ARRAY['provider_capacity'::text, 'ai_funding_window'::text, 'device'::text, 'rate_limit'::text])))
);

CREATE TABLE public."ImageProcessingOrphan" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    "attemptId" uuid,
    reason text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ImageProcessingSubmission" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "publicId" text DEFAULT ('IPS-'::text || upper(replace((gen_random_uuid())::text, '-'::text, ''::text))) NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ImageProcessingSubmissionJob" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "submissionId" uuid NOT NULL,
    "jobId" uuid NOT NULL,
    disposition text NOT NULL,
    "baselineAttempts" integer NOT NULL,
    CONSTRAINT "ImageProcessingSubmissionJob_baseline_check" CHECK (("baselineAttempts" >= 0)),
    CONSTRAINT "ImageProcessingSubmissionJob_disposition_check" CHECK ((disposition = ANY (ARRAY['new'::text, 'reused'::text, 'running'::text, 'retry'::text])))
);

CREATE TABLE public."ImageSighting" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "imageId" uuid NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    "deviceId" uuid NOT NULL,
    "assetKey" text NOT NULL,
    "cloudIdentifier" text,
    "localIdentifier" text,
    "sourceType" text NOT NULL,
    "mediaSubtypes" text[] DEFAULT '{}'::text[] NOT NULL,
    "originalFilename" text,
    "pixelWidth" integer,
    "pixelHeight" integer,
    "hasAdjustments" boolean DEFAULT false NOT NULL,
    "capturedAt" timestamp without time zone,
    "capturedAtOffsetMinutes" integer,
    "addedAt" timestamp without time zone,
    location jsonb,
    "placeName" text,
    camera jsonb,
    "matchKind" text NOT NULL,
    "hashDistance" integer,
    "aspectGate" boolean,
    "observedAt" timestamp without time zone NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "ImageSighting_matchKind_check" CHECK (("matchKind" = ANY (ARRAY['import'::text, 'libraryMatch'::text]))),
    CONSTRAINT "ImageSighting_sourceType_check" CHECK (("sourceType" = ANY (ARRAY['userLibrary'::text, 'cloudShared'::text, 'iTunesSynced'::text])))
);

CREATE TABLE public."ImportPreparedLine" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "preparedOrderId" uuid NOT NULL,
    "stableLineId" text NOT NULL,
    "position" integer NOT NULL,
    line jsonb NOT NULL,
    identifiers jsonb NOT NULL,
    candidates jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ImportPreparedOrder" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    "prepareOperationId" text NOT NULL,
    "itemOperationId" text NOT NULL,
    "stableOrderId" text NOT NULL,
    "sourceKind" text NOT NULL,
    "sourceExternalKey" text NOT NULL,
    "sourceChecksum" text NOT NULL,
    "evidenceChecksum" text NOT NULL,
    "extractionRevision" text NOT NULL,
    extraction jsonb NOT NULL,
    "primaryDocumentImageId" uuid,
    "screenshotImageId" uuid,
    "targetFingerprint" text NOT NULL,
    "evidenceFingerprint" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "targetPurchaseId" uuid,
    "vendorId" uuid,
    CONSTRAINT "ImportPreparedOrder_source_kind_check" CHECK (("sourceKind" = ANY (ARRAY['browser_order'::text, 'mail_message'::text, 'mail_attachment'::text, 'receipt_photo'::text, 'vendor_export'::text])))
);

CREATE TABLE public."ImportSourceClaim" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    "vendorAccountId" uuid,
    kind text NOT NULL,
    "externalKey" text NOT NULL,
    checksum text NOT NULL,
    "firstRunId" uuid NOT NULL,
    "lastRunId" uuid NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "canonicalClaimId" uuid,
    CONSTRAINT "ImportSourceClaim_canonical_self_check" CHECK ((("canonicalClaimId" IS NULL) OR ("canonicalClaimId" <> id))),
    CONSTRAINT "ImportSourceClaim_kind_check" CHECK ((kind = ANY (ARRAY['browser_order'::text, 'mail_message'::text, 'mail_attachment'::text, 'receipt_photo'::text, 'vendor_export'::text])))
);

CREATE TABLE public."ImportSourceOrder" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "sourceClaimId" uuid NOT NULL,
    "orderKey" text NOT NULL,
    "purchaseId" uuid,
    checksum text NOT NULL,
    "outputFingerprint" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "originalOrder" jsonb,
    "acceptedObservationId" uuid
);

CREATE TABLE public."ImportSourceProduct" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "sourceOrderId" uuid NOT NULL,
    "lineIndex" integer NOT NULL,
    "productId" uuid,
    "expenseId" uuid,
    CONSTRAINT "ImportSourceProduct_lineIndex_check" CHECK (("lineIndex" >= 0))
);

CREATE TABLE public."Ingredient" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    "naKinds" text[] DEFAULT '{}'::text[] NOT NULL,
    "usuallyOnHand" boolean DEFAULT false NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "recipeId" uuid
);

CREATE TABLE public."InventoryEntry" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "productId" uuid NOT NULL,
    "amountValue" double precision NOT NULL,
    "amountUnit" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "locationId" uuid NOT NULL,
    "verifiedAt" timestamp without time zone,
    placement text DEFAULT 'stock'::text NOT NULL,
    "ownershipMode" text DEFAULT 'inherit'::text NOT NULL,
    "ownerLedgerPartyId" uuid,
    CONSTRAINT "InventoryEntry_ownershipMode_check" CHECK (("ownershipMode" = ANY (ARRAY['inherit'::text, 'explicit'::text]))),
    CONSTRAINT "InventoryEntry_ownership_valid" CHECK ((("ownershipMode" = 'explicit'::text) OR ("ownerLedgerPartyId" IS NULL))),
    CONSTRAINT "InventoryEntry_placement_check" CHECK ((placement = ANY (ARRAY['stock'::text, 'installed'::text])))
);

CREATE TABLE public."InventoryReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'inventory'::text NOT NULL,
    valuation double precision,
    "valuationDecision" jsonb,
    "valuationComputedAt" timestamp without time zone,
    "valuationSort" double precision,
    ownership jsonb,
    "ownershipDecision" jsonb,
    "ownershipComputedAt" timestamp without time zone,
    "ownershipSort" text
);

CREATE TABLE public."KeyRev" (
    key text NOT NULL,
    rev bigint DEFAULT 0 NOT NULL,
    CONSTRAINT "KeyRev_retired_key_check" CHECK (((key !~~ 'index:transaction.accountAmount:%'::text) AND (key !~~ 'index:manualTransaction.accountMerchant:%'::text)))
);

CREATE TABLE public."LedgerParty" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "userId" text,
    CONSTRAINT "LedgerParty_kind_check" CHECK ((kind = ANY (ARRAY['member'::text, 'guest'::text, 'household'::text]))),
    CONSTRAINT "LedgerParty_user_member_check" CHECK ((("userId" IS NULL) OR (kind = 'member'::text)))
);

CREATE TABLE public."LedgerSourceClaim" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "expenseId" uuid,
    "ledgerTransferId" uuid,
    source text NOT NULL,
    "sourceKey" text NOT NULL,
    "sourceKeyVersion" integer NOT NULL,
    "normalizedEvidence" jsonb NOT NULL,
    "targetAmountMinor" bigint NOT NULL,
    "reconciliationDecision" text NOT NULL,
    "reconciliationNote" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "LedgerSourceClaim_owner_check" CHECK ((("expenseId" IS NOT NULL) <> ("ledgerTransferId" IS NOT NULL))),
    CONSTRAINT "LedgerSourceClaim_reconciliation_check" CHECK (((abs("targetAmountMinor") <= '100000000000000'::bigint) AND COALESCE((jsonb_typeof(("normalizedEvidence" -> 'amount'::text)) = 'number'::text), false) AND (((("normalizedEvidence" ->> 'amount'::text))::numeric * (100)::numeric) = trunc(((("normalizedEvidence" ->> 'amount'::text))::numeric * (100)::numeric))) AND (abs(((("normalizedEvidence" ->> 'amount'::text))::numeric * (100)::numeric)) <= ('100000000000000'::bigint)::numeric) AND ((("reconciliationDecision" = 'amounts_match'::text) AND ("reconciliationNote" IS NULL) AND (((("normalizedEvidence" ->> 'amount'::text))::numeric * (100)::numeric) = ("targetAmountMinor")::numeric)) OR (("reconciliationDecision" = 'accept_target_amount'::text) AND (length(TRIM(BOTH FROM "reconciliationNote")) > 0) AND (((("normalizedEvidence" ->> 'amount'::text))::numeric * (100)::numeric) <> ("targetAmountMinor")::numeric))))),
    CONSTRAINT "LedgerSourceClaim_sourceKeyVersion_check" CHECK (("sourceKeyVersion" > 0)),
    CONSTRAINT "LedgerSourceClaim_source_check" CHECK (((source ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (source = lower(TRIM(BOTH FROM source)))))
);

CREATE TABLE public."LedgerTransfer" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "fromPartyId" uuid NOT NULL,
    "toPartyId" uuid NOT NULL,
    "amountMinor" bigint NOT NULL,
    date date NOT NULL,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "LedgerTransfer_amount_whole_cent_check" CHECK ((("amountMinor" > 0) AND ("amountMinor" <= '100000000000000'::bigint)))
);

CREATE TABLE public."Location" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "lastBulkInventory" timestamp without time zone,
    "parentId" uuid,
    "productId" uuid,
    type text NOT NULL,
    notes text,
    CONSTRAINT "Location_classification_type_productId_check" CHECK (((type <> 'furniture'::text) OR ("productId" IS NOT NULL)))
);

CREATE TABLE public."LocationReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'location'::text NOT NULL,
    "valuationRollup" jsonb,
    "valuationRollupDecision" jsonb,
    "valuationRollupComputedAt" timestamp without time zone,
    "valuationRollupSort" double precision
);

CREATE TABLE public."MailHandlingReceipt" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    "emailId" uuid NOT NULL,
    key text NOT NULL,
    receipt jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."MailboxCursor" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    provider text DEFAULT 'gmail'::text NOT NULL,
    "historyId" text,
    "lastPolledAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "mailboxId" text NOT NULL,
    coverage jsonb,
    "providerRetryAt" timestamp without time zone,
    "admissionVersion" integer DEFAULT 0 NOT NULL
);

CREATE TABLE public."ManualEntry" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entity text NOT NULL,
    "userId" text NOT NULL,
    payload jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."McpToolCall" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "toolName" text NOT NULL,
    outcome text NOT NULL,
    "registeredAtCall" boolean NOT NULL,
    surface text NOT NULL,
    "entityKind" text,
    release text NOT NULL,
    "occurredAt" timestamp without time zone NOT NULL,
    "ingestedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "userId" text NOT NULL,
    "clientId" text,
    "runId" uuid,
    action text,
    "errorKind" text
);

CREATE TABLE public."Meal" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    date date NOT NULL,
    name text,
    "sortOrder" integer,
    "mealType" text,
    "mealKind" text DEFAULT 'cooked'::text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."MealFoodEntry" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "mealId" uuid NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    "sourceKind" text NOT NULL,
    "ingredientId" uuid,
    "productId" uuid,
    "amountValue" double precision,
    "amountUnit" text,
    name text,
    nutrients jsonb,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "MealFoodEntry_amount_check" CHECK (((("amountValue" IS NULL) AND ("amountUnit" IS NULL)) OR (("amountValue" IS NOT NULL) AND ("amountUnit" IS NOT NULL) AND ("amountValue" > (0)::double precision) AND ("amountValue" < 'Infinity'::double precision) AND (length(TRIM(BOTH FROM "amountUnit")) > 0) AND ("amountUnit" = TRIM(BOTH FROM "amountUnit"))))),
    CONSTRAINT "MealFoodEntry_source_check" CHECK (((("sourceKind" = 'ingredient'::text) AND ("ingredientId" IS NOT NULL) AND ("productId" IS NULL) AND ("amountValue" IS NOT NULL) AND (name IS NULL) AND (nutrients IS NULL)) OR (("sourceKind" = 'product'::text) AND ("ingredientId" IS NULL) AND ("productId" IS NOT NULL) AND ("amountValue" IS NOT NULL) AND (name IS NULL) AND (nutrients IS NULL)) OR (("sourceKind" = 'manual'::text) AND ("ingredientId" IS NULL) AND ("productId" IS NULL) AND (length(TRIM(BOTH FROM name)) > 0) AND (name IS NOT NULL) AND (nutrients IS NOT NULL) AND (jsonb_typeof(nutrients) = 'object'::text) AND (nutrients <> '{}'::jsonb))))
);

CREATE TABLE public."MealRecipe" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "mealId" uuid NOT NULL,
    "recipeId" uuid NOT NULL,
    scale real DEFAULT 1 NOT NULL,
    "sortOrder" integer,
    "estimatedYieldGrams" integer,
    "actualYieldGrams" integer,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "MealRecipe_actualYieldGrams_check" CHECK ((("actualYieldGrams" IS NULL) OR ("actualYieldGrams" > 0))),
    CONSTRAINT "MealRecipe_estimatedYieldGrams_check" CHECK ((("estimatedYieldGrams" IS NULL) OR ("estimatedYieldGrams" > 0)))
);

CREATE TABLE public."MealRecipePortion" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "mealRecipeId" uuid NOT NULL,
    "mealId" uuid NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    "amountValue" double precision NOT NULL,
    "amountUnit" text NOT NULL,
    "confirmedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "MealRecipePortion_amount_check" CHECK (((("amountValue" IS NULL) AND ("amountUnit" IS NULL)) OR (("amountValue" IS NOT NULL) AND ("amountUnit" IS NOT NULL) AND ("amountValue" > (0)::double precision) AND ("amountValue" < 'Infinity'::double precision) AND (length(TRIM(BOTH FROM "amountUnit")) > 0) AND ("amountUnit" = TRIM(BOTH FROM "amountUnit")))))
);

CREATE TABLE public."OrderMail" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    "vendorId" uuid,
    "rawChecksum" text NOT NULL,
    content jsonb DEFAULT '{"snippet": null, "bodyHtml": null, "bodyText": null}'::jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "hasRetainedText" boolean GENERATED ALWAYS AS ((COALESCE(NULLIF(btrim((content ->> 'snippet'::text)), ''::text), NULLIF(btrim((content ->> 'bodyText'::text)), ''::text), NULLIF(btrim((content ->> 'bodyHtml'::text)), ''::text)) IS NOT NULL)) STORED NOT NULL
);

CREATE TABLE public."OrderMailAttachment" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "orderMailId" uuid NOT NULL,
    "providerAttachmentId" text NOT NULL,
    filename text NOT NULL,
    "mimeType" text NOT NULL,
    checksum text NOT NULL,
    "pendingObjectKey" text,
    "imageId" uuid,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "pendingDeleteKeys" text[] DEFAULT '{}'::text[] NOT NULL
);

CREATE TABLE public."OrderMailEvent" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "orderMailId" uuid NOT NULL,
    event text NOT NULL,
    "orderId" text,
    amount double precision,
    currency text,
    "occurredAt" timestamp without time zone,
    "sourceKey" text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    "supersededAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."Pass" (
    name text NOT NULL,
    key text NOT NULL,
    cursor jsonb,
    "claimToken" uuid,
    "claimDeadline" timestamp without time zone,
    attempts integer DEFAULT 0 NOT NULL,
    "availableAt" timestamp without time zone DEFAULT now() NOT NULL,
    "waitCause" text,
    "lastError" text,
    "maxAttempts" integer DEFAULT 5 NOT NULL,
    "runId" uuid,
    "doneAt" timestamp without time zone,
    "cancelledAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "durationHistory" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "claimPartition" text,
    "wakeVersion" integer DEFAULT 0 NOT NULL,
    "transientFailures" integer DEFAULT 0 NOT NULL,
    "admittedAt" timestamp(3) without time zone,
    CONSTRAINT "Pass_retired_name_check" CHECK ((name <> ALL (ARRAY['version.sweep'::text, 'drift.reclassify'::text, 'purchase.dispatch'::text, 'email.purchase-discovery'::text]))),
    CONSTRAINT "Pass_waitCause_check" CHECK ((("waitCause" IS NULL) OR ("waitCause" = ANY (ARRAY['funding'::text, 'provider_capacity'::text, 'in_flight'::text, 'configuration'::text, 'rendition'::text, 'sweep_turn'::text, 'rate_limit'::text, 'device'::text]))))
);

CREATE TABLE public."PhotoGroupProposal" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    "groupKey" text NOT NULL,
    state text DEFAULT 'proposed'::text NOT NULL,
    images jsonb DEFAULT '[]'::jsonb NOT NULL,
    skip jsonb DEFAULT '[]'::jsonb NOT NULL,
    "productKind" text NOT NULL,
    "productId" uuid,
    "productCreate" jsonb,
    "productCreateCategoryId" uuid,
    "inventoryLocationId" uuid,
    inventory jsonb,
    "inventoryOwnerPartyId" uuid,
    evidence text,
    "conflictProductIds" jsonb,
    "lastError" text,
    "committedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    origin text,
    review jsonb,
    "productCreateBrandId" uuid,
    "sourceManufacturer" text,
    CONSTRAINT "PhotoGroupProposal_origin_check" CHECK (((origin IS NULL) OR (origin = ANY (ARRAY['coordinator'::text, 'external_agent'::text, 'member'::text])))),
    CONSTRAINT "PhotoGroupProposal_product_kind_check" CHECK (("productKind" = ANY (ARRAY['existing'::text, 'create'::text]))),
    CONSTRAINT "PhotoGroupProposal_state_check" CHECK ((state = ANY (ARRAY['proposed'::text, 'committed'::text, 'discarded'::text])))
);

CREATE TABLE public."PhotoInventoryEvidence" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "locationId" uuid NOT NULL,
    "runId" uuid,
    fingerprint text NOT NULL,
    "sourceSnapshot" jsonb NOT NULL,
    result jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."PhotoRunImage" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    "imageId" uuid NOT NULL,
    "workKey" text DEFAULT ''::text NOT NULL,
    "position" integer,
    state text DEFAULT 'pending'::text NOT NULL,
    "targetFingerprint" text NOT NULL,
    outcome text,
    "skipReason" text,
    "commitReceipt" jsonb,
    "completedAt" timestamp without time zone,
    "deviceWorkState" text,
    "deviceWorkAttempts" integer DEFAULT 0 NOT NULL,
    "deviceWorkError" text,
    "deviceWorkUpdatedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "PhotoRunImage_device_state_check" CHECK ((("deviceWorkState" IS NULL) OR ("deviceWorkState" = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text, 'failed'::text, 'completed'::text])))),
    CONSTRAINT "PhotoRunImage_outcome_check" CHECK (((outcome IS NULL) OR (outcome = ANY (ARRAY['attached'::text, 'skipped'::text])))),
    CONSTRAINT "PhotoRunImage_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'prepared'::text, 'completed'::text, 'skipped'::text, 'unresolved'::text, 'needs_evidence'::text, 'unavailable'::text])))
);

CREATE TABLE public."Plant" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    "gardenGuideKey" text,
    verdict text,
    "ingredientId" uuid,
    "latinName" text,
    breeding text,
    "daysFromSowMin" integer,
    "daysFromSowMax" integer,
    "daysFromTransplantMin" integer,
    "daysFromTransplantMax" integer,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."Planting" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "plantId" uuid NOT NULL,
    outcome text,
    "sourceProductId" uuid,
    "locationId" uuid,
    "taskId" uuid,
    status text DEFAULT 'planned'::text NOT NULL,
    quantity text,
    notes text,
    "plannedWindow" text,
    "sowedOn" date,
    "transplantedOn" date,
    "finishedOn" date,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."Product" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    fdc_id integer,
    model text,
    "expectedQuantity" integer,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "ingredientId" uuid,
    "growsPlantId" uuid,
    "categoryId" uuid,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    price real,
    "usdaUnavailable" boolean,
    "stockTracked" boolean,
    "labelNutrition" jsonb,
    "acquisitionOrigin" text DEFAULT 'unknown'::text NOT NULL,
    kind text,
    commodity boolean DEFAULT false NOT NULL,
    "brandId" uuid,
    CONSTRAINT "Product_kind_check" CHECK (((kind IS NULL) OR (kind = ANY (ARRAY['consumable'::text, 'durable'::text]))))
);

CREATE TABLE public."ProductCategory" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    description text,
    "parentId" uuid,
    "sortOrder" integer DEFAULT 0 NOT NULL,
    feature text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "spendingCategoryMode" text DEFAULT 'inherit'::text NOT NULL,
    "spendingCategoryId" uuid,
    emoji text,
    "stockTracked" boolean,
    CONSTRAINT "ProductCategory_feature_check" CHECK (((feature IS NULL) OR (feature = ANY (ARRAY['food'::text, 'books'::text, 'music'::text, 'tools'::text, 'tool-consumables'::text, 'tool-accessories'::text, 'storage'::text, 'hardware'::text, 'electronics'::text, 'software'::text, 'services'::text, 'household'::text, 'supplies'::text, 'apparel'::text, 'planting'::text])))),
    CONSTRAINT "ProductCategory_sortOrder_check" CHECK (("sortOrder" >= 0)),
    CONSTRAINT "ProductCategory_spendingCategoryMode_check" CHECK (("spendingCategoryMode" = ANY (ARRAY['inherit'::text, 'mapped'::text, 'blocked'::text]))),
    CONSTRAINT "ProductCategory_spending_mapping_check" CHECK ((("spendingCategoryMode" = 'mapped'::text) = ("spendingCategoryId" IS NOT NULL)))
);

CREATE TABLE public."ProductConversionCoverage" (
    "productId" uuid NOT NULL,
    "coverageTier" text NOT NULL,
    "coveredKinds" text[] DEFAULT '{}'::text[] NOT NULL,
    "applicableKinds" text[] DEFAULT '{}'::text[] NOT NULL,
    "islandCount" integer DEFAULT 0 NOT NULL,
    status text DEFAULT 'ready'::text NOT NULL,
    "engineVersion" text NOT NULL,
    "computedAt" timestamp without time zone NOT NULL
);

CREATE VIEW public."ProductCostView" AS
 SELECT p.id AS "entityId",
    'product'::text AS kind,
    v.value,
    ((v.value ->> 'amount'::text))::double precision AS "sortNumber",
    NULL::text AS "sortText",
    NULL::timestamp without time zone AS "sortDate",
        CASE
            WHEN (v.value IS NULL) THEN '{"outcome": {"kind": "empty", "reason": "unset"}, "provenance": {"kind": "computed"}}'::jsonb
            ELSE '{"outcome": {"kind": "value"}, "provenance": {"kind": "computed"}}'::jsonb
        END AS "decidedBy",
    (now() AT TIME ZONE 'UTC'::text) AS "computedAt"
   FROM ((public."Product" p
     JOIN public."Entity" identity ON (((identity.id = p.id) AND (identity.kind = 'product'::text))))
     CROSS JOIN LATERAL ( SELECT
                CASE
                    WHEN (count(*) > 0) THEN jsonb_build_object('kind'::text, 'service_charge'::text, 'amount', (round((avg(e."costMinor") / (100)::numeric), 2))::double precision, 'chargeCount', (count(*))::integer, 'chargeTotal', ((sum(e."costMinor") / 100.0))::double precision, 'latestCharge', ((((array_agg(e."costMinor" ORDER BY e.date DESC, e.id DESC) FILTER (WHERE (e.date IS NOT NULL)))[1])::numeric / 100.0))::double precision)
                    ELSE NULL::jsonb
                END AS value
           FROM public."Expense" e
          WHERE ((e."productId" = p.id) AND (e."deletedAt" IS NULL) AND (e.future = false) AND (e."costMinor" > 0))) v)
  WHERE ((p."deletedAt" IS NULL) AND (identity."deletedAt" IS NULL) AND COALESCE(( SELECT COALESCE((r1."categoryId" IN ( WITH RECURSIVE ih0s AS (
                         SELECT ih0n.id,
                            0 AS ih_depth,
                            ARRAY[ih0n.id] AS ih_visited
                           FROM public."ProductCategory" ih0n
                          WHERE ((ih0n.feature IS NOT NULL) AND (ih0n.feature = ANY (ARRAY['software'::text, 'services'::text])) AND (ih0n."deletedAt" IS NULL))
                        UNION ALL
                         SELECT ih0n.id,
                            (ih0s_1.ih_depth + 1),
                            (ih0s_1.ih_visited || ih0n.id)
                           FROM (ih0s ih0s_1
                             JOIN public."ProductCategory" ih0n ON ((ih0n."parentId" = ih0s_1.id)))
                          WHERE ((NOT (ih0n.feature IS NOT NULL)) AND (ih0s_1.ih_depth < 2) AND (array_position(ih0s_1.ih_visited, ih0n.id) IS NULL) AND (ih0n."deletedAt" IS NULL))
                        )
                 SELECT ih0s.id
                   FROM ih0s)), false) AS "coalesce"
           FROM public."Product" r1
          WHERE ((r1.id = p.id) AND (r1."deletedAt" IS NULL))
         LIMIT 1), false));

CREATE TABLE public."ProductReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'product'::text NOT NULL,
    price double precision,
    "priceDecision" jsonb,
    "priceComputedAt" timestamp without time zone,
    "priceSort" double precision,
    "readFacts" jsonb,
    "readFactsDecision" jsonb,
    "readFactsComputedAt" timestamp without time zone,
    "readFactsSort" text,
    food jsonb,
    "foodDecision" jsonb,
    "foodComputedAt" timestamp without time zone,
    "foodSort" text,
    ownership jsonb,
    "ownershipDecision" jsonb,
    "ownershipComputedAt" timestamp without time zone,
    "ownershipSort" text
);

CREATE TABLE public."ProductUnitMapping" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "productId" uuid NOT NULL,
    "aValue" double precision NOT NULL,
    "aUnit" text NOT NULL,
    "bValue" double precision NOT NULL,
    "bUnit" text NOT NULL,
    source text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."Project" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'planning'::text NOT NULL,
    kind text,
    locations text[] DEFAULT '{}'::text[] NOT NULL,
    "locationsMode" text DEFAULT 'inherit'::text NOT NULL,
    "defaultTrade" text,
    "costEstimate" double precision,
    "parentProjectId" uuid,
    "startDate" date,
    "endDate" date,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    emoji text,
    "assigneeId" uuid,
    "assigneeMode" text DEFAULT 'inherit'::text NOT NULL
);

CREATE TABLE public."ProjectReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'project'::text NOT NULL,
    "completionYear" text,
    "completionYearDecision" jsonb,
    "completionYearComputedAt" timestamp without time zone,
    "completionYearSort" text,
    "workDiagnosticFacts" jsonb,
    "workDiagnosticFactsDecision" jsonb,
    "workDiagnosticFactsComputedAt" timestamp without time zone,
    "workDiagnosticFactsSort" text,
    rollups jsonb,
    "rollupsDecision" jsonb,
    "rollupsComputedAt" timestamp without time zone,
    "rollupsSort" text
);

CREATE VIEW public."ProjectStartDateView" AS
 SELECT "Project".id AS "entityId",
    'project'::text AS kind,
    to_jsonb((d.value)::text) AS value,
    (d.value)::timestamp without time zone AS "sortDate",
    NULL::double precision AS "sortNumber",
    NULL::text AS "sortText",
    jsonb_build_object('outcome',
        CASE
            WHEN (d.value IS NULL) THEN '{"kind": "empty", "reason": "unset"}'::jsonb
            ELSE '{"kind": "value"}'::jsonb
        END, 'provenance'::text,
        CASE
            WHEN ("Project"."startDate" IS NULL) THEN '{"kind": "computed"}'::jsonb
            ELSE '{"kind": "own", "ownership": {"kind": "record"}}'::jsonb
        END) AS "decidedBy",
    d."computedAt"
   FROM ((public."Project"
     JOIN public."Entity" identity ON (((identity.id = "Project".id) AND (identity.kind = 'project'::text))))
     JOIN ( SELECT p.id AS "entityId",
            COALESCE(p."startDate", ((s.rollups #>> '{dateWindow,derivedStart}'::text[]))::date) AS value,
                CASE
                    WHEN (p."startDate" IS NOT NULL) THEN (now() AT TIME ZONE 'UTC'::text)
                    ELSE s."rollupsComputedAt"
                END AS "computedAt"
           FROM (public."Project" p
             LEFT JOIN public."ProjectReadSnapshot" s ON ((s."entityId" = p.id)))
          WHERE (p."deletedAt" IS NULL)) d ON ((d."entityId" = "Project".id)))
  WHERE (("Project"."deletedAt" IS NULL) AND (identity."deletedAt" IS NULL));

CREATE TABLE public."Purchase" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "vendorId" uuid NOT NULL,
    "vendorAccountId" uuid,
    "defaultProjectId" uuid,
    "defaultTrade" text,
    "orderId" text,
    "displayLabel" text,
    date date,
    "statedTotalMinor" bigint,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "runId" uuid,
    "spendingCategoryId" uuid,
    "itemizationExpectation" text,
    "spendingCategoryOrigin" text DEFAULT 'legacy'::text NOT NULL,
    "purchaserOverrideId" uuid,
    CONSTRAINT "Purchase_spendingCategoryOrigin_check" CHECK (("spendingCategoryOrigin" = ANY (ARRAY['legacy'::text, 'manual'::text, 'source'::text]))),
    CONSTRAINT "Purchase_statedTotal_minor_range_check" CHECK ((("statedTotalMinor" IS NULL) OR (abs("statedTotalMinor") <= '100000000000000'::bigint)))
);

CREATE TABLE public."PurchasePaymentEvidence" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "purchaseId" uuid,
    "sourceClaimId" uuid,
    "amountMinor" bigint NOT NULL,
    "chargedAt" timestamp without time zone,
    "cardLastFour" text,
    description text,
    "evidenceIndex" integer NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    tender text DEFAULT 'unknown'::text NOT NULL,
    "orderObservationId" uuid,
    CONSTRAINT "PurchasePaymentEvidence_amount_minor_range_check" CHECK ((abs("amountMinor") <= '100000000000000'::bigint)),
    CONSTRAINT "PurchasePaymentEvidence_tender_check" CHECK ((tender = ANY (ARRAY['card'::text, 'stored_value'::text, 'unknown'::text])))
);

CREATE TABLE public."QualitySnapshot" (
    "entityId" uuid NOT NULL,
    kind text NOT NULL,
    "rulesVersion" integer NOT NULL,
    checks jsonb NOT NULL,
    "computedAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."Recipe" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "sourceType" text,
    "sourceUrl" text,
    "sourceLabel" text,
    "cookbookId" uuid,
    "forkedFromRecipeId" uuid,
    yield jsonb,
    servings integer,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    notes text,
    totals jsonb,
    "totalsComputedAt" timestamp without time zone,
    "activeMinutes" integer,
    "totalMinutes" integer,
    meta jsonb,
    "totalsPublishedAt" timestamp without time zone,
    CONSTRAINT "Recipe_sourceType_check" CHECK ((("sourceType" IS NULL) OR ("sourceType" = ANY (ARRAY['Book'::text, 'Website'::text, 'Other'::text]))))
);

CREATE TABLE public."RecipeSection" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "recipeId" uuid NOT NULL,
    name text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    instructions jsonb DEFAULT '[]'::jsonb NOT NULL,
    "sortOrder" integer
);

CREATE TABLE public."RecipeSectionIngredient" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "recipeSectionId" uuid NOT NULL,
    "ingredientId" uuid NOT NULL,
    amounts jsonb DEFAULT '[]'::jsonb NOT NULL,
    "rawLine" text,
    modifier text,
    "sortOrder" integer,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."RecordKey" (
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    entity text NOT NULL,
    "naturalKey" text NOT NULL,
    "entityId" uuid NOT NULL,
    minted boolean DEFAULT false NOT NULL,
    "rejectedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "mergedAt" timestamp without time zone
);

CREATE TABLE public."Run" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "ledgerPartyId" uuid,
    "actorName" text NOT NULL,
    "vendorAccountId" uuid,
    "vendorId" uuid,
    purpose text DEFAULT 'account_sync'::text NOT NULL,
    trigger text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    "coordinatorModel" text DEFAULT 'gpt-6-sol'::text NOT NULL,
    "skillRevision" text DEFAULT 'purchase-import@1'::text NOT NULL,
    "runtimeRevision" text DEFAULT 'pi-durable@1'::text NOT NULL,
    "decisionRevision" integer DEFAULT 1 NOT NULL,
    "startedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "endedAt" timestamp without time zone,
    "ordersSeen" integer DEFAULT 0 NOT NULL,
    imported integer DEFAULT 0 NOT NULL,
    updated integer DEFAULT 0 NOT NULL,
    skipped integer DEFAULT 0 NOT NULL,
    "auditedAt" timestamp without time zone,
    "failureCode" text,
    notes text,
    "dispatchError" text,
    "coordinatorStartedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "actorUserId" text NOT NULL,
    "actorEmail" text NOT NULL,
    "actorLedgerPartyShortcode" text,
    "actorLedgerPartyName" text,
    "actorLedgerPartyKind" text,
    "predecessorRunId" uuid,
    "dispatchEventId" text,
    "agentSessionId" text,
    channel text DEFAULT 'web'::text NOT NULL,
    "oauthClientId" text,
    "deviceId" uuid,
    "clientKey" text,
    input jsonb,
    progress jsonb,
    routine boolean DEFAULT false NOT NULL,
    cause text,
    attempt integer,
    "parentRunId" uuid,
    "retiredAt" timestamp without time zone,
    "retirementReason" text,
    "liveProgress" jsonb,
    "progressHistory" jsonb,
    "progressEventIds" jsonb,
    "heartbeatAt" timestamp without time zone,
    CONSTRAINT "Run_attempt_positive" CHECK (((attempt IS NULL) OR (attempt > 0))),
    CONSTRAINT "Run_cause_check" CHECK ((cause = ANY (ARRAY['member_request'::text, 'scheduled'::text, 'source_discovered'::text, 'import_completed'::text, 'evidence_changed'::text, 'retry'::text]))),
    CONSTRAINT "Run_channel_check" CHECK ((channel = ANY (ARRAY['web'::text, 'api'::text, 'mcp'::text, 'caldav'::text, 'system'::text]))),
    CONSTRAINT "Run_import_party_check" CHECK (((purpose <> ALL (ARRAY['account_sync'::text, 'mail_import'::text, 'purchase_validation'::text, 'product_enrichment'::text, 'photo_inventory'::text, 'mail_discovery'::text])) OR (("ledgerPartyId" IS NOT NULL) AND ("actorLedgerPartyShortcode" IS NOT NULL)))),
    CONSTRAINT "Run_photo_inventory_no_vendor_check" CHECK (((purpose <> 'photo_inventory'::text) OR ("vendorAccountId" IS NULL))),
    CONSTRAINT "Run_purpose_check" CHECK ((purpose = ANY (ARRAY['account_sync'::text, 'mail_import'::text, 'purchase_validation'::text, 'product_enrichment'::text, 'agent_work'::text, 'member_session'::text, 'photo_inventory'::text, 'ai_suggest'::text, 'ai_refresh'::text, 'background'::text, 'file_import'::text, 'mail_search'::text, 'mail_discovery'::text, 'mail_reclassify'::text, 'connection_discovery'::text, 'maintenance'::text, 'derived_refresh'::text, 'sweep'::text]))),
    CONSTRAINT "Run_status_check" CHECK ((status = ANY (ARRAY['running'::text, 'paused'::text, 'paused_auth'::text, 'paused_offline'::text, 'needs_review'::text, 'completed'::text, 'failed'::text, 'dispatch_failed'::text]))),
    CONSTRAINT "Run_trigger_check" CHECK ((trigger = ANY (ARRAY['foreground'::text, 'discovery'::text, 'manual'::text, 'backfill'::text, 'scheduled'::text, 'ephemeral'::text])))
);

CREATE TABLE public."RunControlEvent" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    action text NOT NULL,
    "controllerUserId" text NOT NULL,
    "controllerName" text NOT NULL,
    "controllerEmail" text NOT NULL,
    "controllerLedgerPartyId" uuid NOT NULL,
    "controllerLedgerPartyShortcode" text NOT NULL,
    "controllerLedgerPartyName" text NOT NULL,
    "controllerLedgerPartyKind" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "RunControlEvent_action_check" CHECK ((action = ANY (ARRAY['prompt'::text, 'abort'::text, 'pause'::text, 'resume'::text, 'cancel'::text, 'approve'::text, 'reject'::text, 'retry'::text, 'retry_dispatch'::text, 'upload_evidence'::text, 'no_evidence_available'::text, 'escalate_sol'::text])))
);

CREATE TABLE public."RunOperation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    executor jsonb,
    "runId" uuid NOT NULL,
    "operationId" text NOT NULL,
    kind text NOT NULL,
    "inputFingerprint" text NOT NULL,
    state text DEFAULT 'started'::text NOT NULL,
    result jsonb,
    error text,
    "startedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "completedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "RunOperation_state_check" CHECK ((state = ANY (ARRAY['started'::text, 'completed'::text, 'failed'::text])))
);

CREATE TABLE public."RunPushRegistration" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    "deviceId" uuid NOT NULL,
    kind text NOT NULL,
    "pushToken" text NOT NULL,
    "apnsEnvironment" text NOT NULL,
    "appIdentity" text NOT NULL,
    "lastStateKey" text,
    "lastSentAt" timestamp without time zone,
    "lastError" text,
    "endedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "RunPushRegistration_app_identity_check" CHECK (("appIdentity" = ANY (ARRAY['production'::text, 'development'::text]))),
    CONSTRAINT "RunPushRegistration_environment_check" CHECK (("apnsEnvironment" = ANY (ARRAY['development'::text, 'production'::text]))),
    CONSTRAINT "RunPushRegistration_kind_check" CHECK ((kind = ANY (ARRAY['live_activity'::text, 'alert'::text])))
);

CREATE TABLE public."RunStep" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "runId" uuid NOT NULL,
    key text NOT NULL,
    label text NOT NULL,
    "position" integer NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    found integer DEFAULT 0 NOT NULL,
    done integer DEFAULT 0 NOT NULL,
    failed integer DEFAULT 0 NOT NULL,
    skipped integer DEFAULT 0 NOT NULL,
    pages integer DEFAULT 0 NOT NULL,
    cursor jsonb,
    "pausedReason" text,
    "pausedUntil" timestamp without time zone,
    errors jsonb DEFAULT '[]'::jsonb NOT NULL,
    meta jsonb,
    "startedAt" timestamp without time zone,
    "endedAt" timestamp without time zone,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "RunStep_counts_check" CHECK (((found >= 0) AND (done >= 0) AND (failed >= 0) AND (skipped >= 0) AND (pages >= 0))),
    CONSTRAINT "RunStep_state_check" CHECK ((state = ANY (ARRAY['queued'::text, 'running'::text, 'waiting'::text, 'paused'::text, 'done'::text, 'failed'::text])))
);

CREATE TABLE public."ScopeDep" (
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    key text NOT NULL,
    CONSTRAINT "ScopeDep_retired_key_check" CHECK (((key !~~ 'index:transaction.accountAmount:%'::text) AND (key !~~ 'index:manualTransaction.accountMerchant:%'::text)))
);

CREATE TABLE public."ScopeDirty" (
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    lane text NOT NULL,
    seq bigint DEFAULT 1 NOT NULL,
    reason text NOT NULL,
    "claimedSeq" bigint,
    conflicts integer DEFAULT 0 NOT NULL,
    "claimToken" uuid,
    "claimDeadline" timestamp without time zone,
    attempts integer DEFAULT 0 NOT NULL,
    "availableAt" timestamp without time zone DEFAULT now() NOT NULL,
    "waitCause" text,
    "lastError" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "admittedAt" timestamp(3) without time zone,
    CONSTRAINT "ScopeDirty_lane_check" CHECK ((lane = ANY (ARRAY['money'::text, 'catalog'::text]))),
    CONSTRAINT "ScopeDirty_waitCause_check" CHECK ((("waitCause" IS NULL) OR ("waitCause" = ANY (ARRAY['funding'::text, 'provider_capacity'::text, 'in_flight'::text, 'configuration'::text, 'rendition'::text, 'sweep_turn'::text, 'rate_limit'::text, 'device'::text]))))
);

CREATE TABLE public."ScopeState" (
    "scopeKind" text NOT NULL,
    "scopeKey" text NOT NULL,
    version integer NOT NULL,
    rules text NOT NULL,
    gaps jsonb DEFAULT '[]'::jsonb NOT NULL,
    inputs jsonb DEFAULT '[]'::jsonb NOT NULL,
    stage text NOT NULL,
    "nextActor" text,
    "firstGap" text,
    "inputsHash" text,
    "durationMs" integer,
    "errorClass" text,
    error text,
    "reconciledAt" timestamp without time zone,
    "inputsChangedAt" timestamp without time zone,
    "mergedIntoKey" text,
    "reconciliationBasis" jsonb,
    CONSTRAINT "ScopeState_stage_check" CHECK ((stage = ANY (ARRAY['ended'::text, 'stuck'::text, 'working'::text, 'needs_you'::text, 'waiting'::text, 'done'::text])))
);

CREATE TABLE public."SearchDocument" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "entityId" uuid NOT NULL,
    "entityKind" text NOT NULL,
    title text NOT NULL,
    subtitle text,
    "typeHint" text,
    aliases text[] DEFAULT ARRAY[]::text[] NOT NULL,
    keywords text[] DEFAULT ARRAY[]::text[] NOT NULL,
    body text NOT NULL,
    "semanticText" text NOT NULL,
    "normalizedText" text NOT NULL,
    "searchVector" tsvector NOT NULL,
    "sourceHash" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone
);

CREATE TABLE public."Shipment" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    "purchaseId" uuid,
    "purchaseAssociationReviewed" boolean DEFAULT false NOT NULL,
    "carrierId" uuid,
    "trackingNumber" text,
    "extraTrackingNumbers" jsonb DEFAULT '[]'::jsonb NOT NULL,
    purpose text DEFAULT 'unknown'::text NOT NULL,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "orderId" text,
    CONSTRAINT "Shipment_purpose_check" CHECK ((purpose = ANY (ARRAY['incoming'::text, 'outgoing'::text, 'unknown'::text])))
);

CREATE TABLE public."ShipmentIdentityLock" (
    key text NOT NULL,
    revision integer DEFAULT 0 NOT NULL
);

CREATE TABLE public."ShipmentObservation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "shipmentId" uuid NOT NULL,
    "sourceCaptureId" uuid NOT NULL,
    "sourceKey" text NOT NULL,
    "sourcePackageId" uuid NOT NULL,
    "sourceEventKey" text,
    "occurrenceKey" text NOT NULL,
    fingerprint text NOT NULL,
    event jsonb NOT NULL,
    "firstSeenAt" timestamp without time zone NOT NULL,
    "lastSeenAt" timestamp without time zone NOT NULL,
    "supersededById" uuid,
    "memberReviewed" boolean DEFAULT false NOT NULL
);

CREATE TABLE public."ShipmentObservationCapture" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "observationId" uuid NOT NULL,
    "captureId" uuid NOT NULL,
    "firstSeenAt" timestamp without time zone NOT NULL,
    "lastSeenAt" timestamp without time zone NOT NULL
);

CREATE TABLE public."ShipmentPackageObservation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "scopeKey" text NOT NULL,
    "sourceKey" text NOT NULL,
    "packageKey" text NOT NULL,
    "actorUserId" text,
    "values" jsonb NOT NULL,
    manual boolean DEFAULT false NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ShipmentReadSnapshot" (
    "entityId" uuid NOT NULL,
    kind text DEFAULT 'shipment'::text NOT NULL,
    "eventSummary" jsonb,
    "eventSummaryDecision" jsonb,
    "eventSummaryComputedAt" timestamp without time zone,
    "eventSummarySort" text
);

CREATE TABLE public."ShipmentSourceCapture" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "sourceKey" text NOT NULL,
    checksum text NOT NULL,
    "originalContent" jsonb,
    source jsonb NOT NULL,
    "emailId" uuid,
    "actorUserId" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."ShipmentSourcePackage" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "shipmentId" uuid NOT NULL,
    "sourceKey" text NOT NULL,
    "packageKey" text NOT NULL
);

CREATE TABLE public."SourceObservationAnnotation" (
    "observationId" uuid NOT NULL,
    "accountId" uuid,
    disposition text DEFAULT 'open'::text NOT NULL,
    "dispositionReason" text,
    "dispositionNote" text,
    "supersededByObservationId" uuid,
    notes text,
    current boolean DEFAULT true NOT NULL,
    "withdrawnAt" timestamp without time zone,
    "withdrawalImportId" uuid,
    "lastObservedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "SourceObservationAnnotation_disposition_check" CHECK ((((disposition = 'open'::text) AND ("dispositionReason" IS NULL) AND ("dispositionNote" IS NULL)) OR ((disposition = 'ignored'::text) AND ("dispositionReason" = ANY (ARRAY['not_modeled'::text, 'not_a_purchase'::text, 'duplicate_of_other_source'::text, 'pre_cubby'::text, 'other'::text])) AND ("dispositionNote" IS NOT NULL))))
);

CREATE TABLE public."SourceOccurrence" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    source text NOT NULL,
    "identityKind" text NOT NULL,
    "identityScope" text NOT NULL,
    "providerIdentity" text,
    "physicalImportId" uuid,
    "physicalPosition" integer,
    "currentObservationId" uuid,
    "accountId" uuid,
    disposition text DEFAULT 'open'::text NOT NULL,
    "dispositionReason" text,
    "dispositionNote" text,
    "supersededByOccurrenceId" uuid,
    "replacementObservationId" uuid,
    "withdrawnAt" timestamp without time zone,
    "withdrawalImportId" uuid,
    "lastObservedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "acceptedTransactionId" uuid,
    "reviewState" text DEFAULT 'ready'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    "identityProof" jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "SourceOccurrence_dispositionReason_check" CHECK ((("dispositionReason" IS NULL) OR ("dispositionReason" = ANY (ARRAY['not_modeled'::text, 'not_a_purchase'::text, 'duplicate_of_other_source'::text, 'pre_cubby'::text, 'other'::text])))),
    CONSTRAINT "SourceOccurrence_disposition_check" CHECK ((disposition = ANY (ARRAY['open'::text, 'ignored'::text]))),
    CONSTRAINT "SourceOccurrence_disposition_state_check" CHECK ((((disposition = 'open'::text) AND ("dispositionReason" IS NULL) AND ("dispositionNote" IS NULL)) OR ((disposition = 'ignored'::text) AND ("dispositionReason" IS NOT NULL) AND ("dispositionNote" IS NOT NULL)))),
    CONSTRAINT "SourceOccurrence_identityKind_check" CHECK (("identityKind" = ANY (ARRAY['legacy'::text, 'provider'::text, 'positioned'::text, 'reviewed'::text]))),
    CONSTRAINT "SourceOccurrence_identity_check" CHECK (((("identityKind" = 'provider'::text) AND ("providerIdentity" IS NOT NULL) AND ("physicalImportId" IS NULL) AND ("physicalPosition" IS NULL)) OR (("identityKind" = 'positioned'::text) AND ("providerIdentity" IS NULL) AND ("physicalImportId" IS NOT NULL) AND ("physicalPosition" > 0)) OR (("identityKind" = ANY (ARRAY['reviewed'::text, 'legacy'::text])) AND ("providerIdentity" IS NULL) AND ("physicalImportId" IS NULL) AND ("physicalPosition" IS NULL)))),
    CONSTRAINT "SourceOccurrence_reviewState_check" CHECK (("reviewState" = ANY (ARRAY['ready'::text, 'identity_conflict'::text, 'judgment_conflict'::text, 'ownership_conflict'::text, 'revision_order_unknown'::text, 'reappeared'::text]))),
    CONSTRAINT "SourceOccurrence_supersession_check" CHECK ((("supersededByOccurrenceId" IS NULL) OR ("supersededByOccurrenceId" <> id))),
    CONSTRAINT "SourceOccurrence_version_check" CHECK ((version > 0))
);

CREATE TABLE public."SourceOrderObservation" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "sourceClaimId" uuid,
    "orderKey" text NOT NULL,
    "purchaseId" uuid,
    "vendorId" uuid NOT NULL,
    "runId" uuid,
    checksum text NOT NULL,
    extraction jsonb NOT NULL,
    "productBindings" jsonb NOT NULL,
    "primaryDocumentImageId" uuid,
    "screenshotImageId" uuid,
    "contentFingerprint" text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "ledgerPartyId" uuid,
    "emailId" uuid,
    "sourceKind" text DEFAULT 'browser_order'::text NOT NULL,
    "sourceExternalKey" text DEFAULT ''::text NOT NULL,
    "answerHash" text,
    CONSTRAINT "SourceOrderObservation_checksum_check" CHECK ((checksum ~ '^[a-f0-9]{64}$'::text))
);

CREATE TABLE public."SourceTransactionRecord" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "occurrenceId" uuid NOT NULL,
    "factFingerprint" text NOT NULL,
    "batchId" uuid NOT NULL,
    source text NOT NULL,
    "rowPosition" integer,
    "providerTransactionId" text,
    "providerAccountId" text,
    "providerData" jsonb,
    "accountDescriptor" text NOT NULL,
    "statementDate" date NOT NULL,
    "amountMinor" bigint NOT NULL,
    "providerAmountMinor" bigint NOT NULL,
    merchant text,
    "rawDescription" text NOT NULL,
    "sourceCategory" text,
    "providerStatus" text,
    "providerNotes" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    CONSTRAINT "SourceTransactionRecord_amount_range_check" CHECK ((abs("amountMinor") <= '100000000000000'::bigint)),
    CONSTRAINT "SourceTransactionRecord_position_check" CHECK ((("rowPosition" IS NULL) OR ("rowPosition" > 0))),
    CONSTRAINT "SourceTransactionRecord_providerAmount_range_check" CHECK ((abs("providerAmountMinor") <= '100000000000000'::bigint)),
    CONSTRAINT "SourceTransactionRecord_providerStatus_check" CHECK ((("providerStatus" IS NULL) OR ("providerStatus" = ANY (ARRAY['posted'::text, 'pending'::text])))),
    CONSTRAINT "SourceTransactionRecord_source_slug_check" CHECK (((source ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (source = lower(TRIM(BOTH FROM source)))))
);

CREATE TABLE public."SpendingCategory" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    "parentId" uuid,
    "itemizationExpectation" text DEFAULT 'unknown'::text NOT NULL,
    "productExpectation" text DEFAULT 'unknown'::text NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    emoji text,
    "stockTracked" boolean,
    CONSTRAINT "SpendingCategory_itemizationExpectation_check" CHECK (("itemizationExpectation" = ANY (ARRAY['unknown'::text, 'required'::text, 'not_expected'::text]))),
    CONSTRAINT "SpendingCategory_productExpectation_check" CHECK (("productExpectation" = ANY (ARRAY['unknown'::text, 'required'::text, 'not_expected'::text, 'not_allowed'::text])))
);

CREATE TABLE public."Suggestion" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "publicationKey" text NOT NULL,
    family text NOT NULL,
    subject jsonb NOT NULL,
    judgment jsonb NOT NULL,
    producer jsonb,
    evidence jsonb,
    decisions jsonb DEFAULT '[]'::jsonb NOT NULL,
    "runId" uuid,
    "ledgerPartyId" uuid,
    entity text NOT NULL,
    "recordId" uuid,
    field text DEFAULT ''::text NOT NULL,
    "financeReviewFingerprint" text,
    "evaluationId" uuid,
    provenance jsonb,
    "acceptanceReceipt" jsonb,
    "supersessionReceipt" jsonb,
    "currentValue" jsonb,
    "suggestedValue" jsonb DEFAULT 'null'::jsonb NOT NULL,
    confidence real DEFAULT 0 NOT NULL,
    "runnerUpValue" jsonb,
    "runnerUpConfidence" real,
    model text DEFAULT 'unknown'::text NOT NULL,
    kind text DEFAULT 'addition'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    "correctValue" jsonb,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    fingerprint text,
    "confirmedValue" jsonb,
    suppression jsonb,
    active boolean DEFAULT true NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "Suggestion_confidence_check" CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT "Suggestion_domain_owned_family_check" CHECK ((family <> ALL (ARRAY['email_relevance'::text, 'email_link'::text, 'mail_import_outcome'::text]))),
    CONSTRAINT "Suggestion_kind_check" CHECK ((kind = ANY (ARRAY['correction'::text, 'addition'::text]))),
    CONSTRAINT "Suggestion_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'applied'::text, 'rejected'::text, 'superseded'::text, 'resolved'::text])))
);

CREATE TABLE public."Task" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'not_started'::text NOT NULL,
    "projectId" uuid,
    "projectMode" text DEFAULT 'inherit'::text NOT NULL,
    "subjectProductId" uuid,
    "subjectProductMode" text DEFAULT 'inherit'::text NOT NULL,
    "parentTaskId" uuid,
    "dueDate" date,
    "dueEndDate" date,
    trade text,
    "sortOrder" double precision,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "assigneeId" uuid,
    "assigneeMode" text DEFAULT 'inherit'::text NOT NULL,
    "completedOn" date
);

CREATE TABLE public."TransactionImport" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source text NOT NULL,
    label text NOT NULL,
    fingerprint text NOT NULL,
    "dateKind" text DEFAULT 'unknown'::text NOT NULL,
    "rowCountDeclared" integer,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "observedAt" timestamp without time zone DEFAULT now() NOT NULL,
    coverage jsonb,
    "completedAt" timestamp without time zone,
    shortcode text NOT NULL,
    CONSTRAINT "TransactionImport_dateKind_check" CHECK (("dateKind" = ANY (ARRAY['posted'::text, 'transaction'::text, 'unknown'::text]))),
    CONSTRAINT "TransactionImport_rowCountDeclared_check" CHECK ((("rowCountDeclared" IS NULL) OR ("rowCountDeclared" >= 0))),
    CONSTRAINT "TransactionImport_source_slug_check" CHECK (((source ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (source = lower(TRIM(BOTH FROM source)))))
);

CREATE TABLE public."TransactionImportRecord" (
    "importId" uuid NOT NULL,
    "statementRowId" uuid NOT NULL,
    "rowPosition" integer,
    "requestFingerprint" text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT "TransactionImportRecord_position_check" CHECK ((("rowPosition" IS NULL) OR ("rowPosition" > 0)))
);

CREATE TABLE public."UpcLookupCache" (
    upc text NOT NULL,
    manufacturer text,
    brand text,
    "priceDollars" double precision,
    "imageUrl" text,
    status text DEFAULT 'ready'::text NOT NULL,
    "fetchedAt" timestamp without time zone NOT NULL,
    name text,
    category text,
    description text,
    source text DEFAULT 'upcitemdb'::text NOT NULL
);

CREATE TABLE public."Vendor" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    name text NOT NULL,
    website text,
    "orderUrlTemplate" text,
    "orderEvidence" text,
    "orderEmailSenders" text[] DEFAULT '{}'::text[] NOT NULL,
    "browserDomains" text[] DEFAULT '{}'::text[] NOT NULL,
    "agentHints" jsonb DEFAULT '{"notes": [], "pagination": null, "ordersListUrl": null, "orderLinkPattern": null}'::jsonb NOT NULL,
    "returnWindowDays" integer,
    notes text,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "itemizationExpectation" text,
    "spendingProfile" text DEFAULT 'unspecified'::text NOT NULL,
    "defaultSpendingCategoryId" uuid,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    "systemKey" text,
    "orderEmailSenderPolicies" jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT "Vendor_orderEvidence_check" CHECK ((("orderEvidence" IS NULL) OR ("orderEvidence" = ANY (ARRAY['online_account'::text, 'receipt_only'::text, 'not_expected'::text])))),
    CONSTRAINT "Vendor_returnWindowDays_check" CHECK ((("returnWindowDays" IS NULL) OR ("returnWindowDays" >= 0))),
    CONSTRAINT "Vendor_spendingProfile_check" CHECK (("spendingProfile" = ANY (ARRAY['unspecified'::text, 'mixed_retail'::text, 'food_retail'::text, 'restaurant'::text, 'coffee_shop'::text, 'single_category'::text])))
);

CREATE TABLE public."VendorAccount" (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shortcode text NOT NULL,
    "vendorId" uuid NOT NULL,
    "ledgerPartyId" uuid NOT NULL,
    "inventoryOwnerDefaultEnabled" boolean DEFAULT false NOT NULL,
    cursor jsonb DEFAULT '{"newestOrderAt": null, "orderIdsOnNewestDate": [], "backfillBeforeOrderAt": null, "earliestAvailableOrderAt": null}'::jsonb NOT NULL,
    "createdAt" timestamp without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp without time zone DEFAULT now() NOT NULL,
    "deletedAt" timestamp without time zone,
    "standingMailPurchaser" boolean DEFAULT false NOT NULL
);

CREATE TABLE public.account (
    id text NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id text NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp without time zone,
    refresh_token_expires_at timestamp without time zone,
    scope text,
    password text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone NOT NULL
);

CREATE TABLE public.apikey (
    id text NOT NULL,
    name text,
    start text,
    prefix text,
    key text NOT NULL,
    reference_id text NOT NULL,
    config_id text DEFAULT 'default'::text NOT NULL,
    refill_interval integer,
    refill_amount integer,
    last_refill_at timestamp without time zone,
    enabled boolean DEFAULT true,
    rate_limit_enabled boolean DEFAULT true,
    rate_limit_time_window integer DEFAULT 86400000,
    rate_limit_max integer DEFAULT 10,
    request_count integer DEFAULT 0,
    remaining integer,
    last_request timestamp without time zone,
    expires_at timestamp without time zone,
    created_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    permissions text,
    metadata text
);

CREATE TABLE public.jwks (
    id text NOT NULL,
    public_key text NOT NULL,
    private_key text NOT NULL,
    created_at timestamp without time zone NOT NULL,
    expires_at timestamp without time zone,
    alg text,
    crv text
);

CREATE TABLE public.oauth_access_token (
    id text NOT NULL,
    token text,
    client_id text NOT NULL,
    session_id text,
    user_id text,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    refresh_id text,
    expires_at timestamp without time zone,
    created_at timestamp without time zone,
    revoked timestamp without time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);

CREATE TABLE public.oauth_client (
    id text NOT NULL,
    client_id text NOT NULL,
    client_secret text,
    client_discovery_id text,
    disabled boolean DEFAULT false,
    skip_consent boolean,
    enable_end_session boolean,
    subject_type text,
    scopes text[],
    client_credentials_scopes text[] DEFAULT '{}'::text[],
    user_id text,
    created_at timestamp without time zone,
    updated_at timestamp without time zone,
    name text,
    uri text,
    icon text,
    contacts text[],
    tos text,
    policy text,
    software_id text,
    software_version text,
    software_statement text,
    redirect_uris text[] NOT NULL,
    post_logout_redirect_uris text[],
    backchannel_logout_uri text,
    backchannel_logout_session_required boolean,
    token_endpoint_auth_method text,
    grant_types text[],
    response_types text[],
    application_type text,
    jwks text,
    jwks_uri text,
    dpop_bound_access_tokens boolean DEFAULT false,
    require_pkce boolean,
    reference_id text,
    metadata jsonb
);

CREATE TABLE public.oauth_client_assertion (
    id text NOT NULL,
    expires_at timestamp without time zone NOT NULL
);

CREATE TABLE public.oauth_client_resource (
    id text NOT NULL,
    client_id text NOT NULL,
    resource_id text NOT NULL,
    metadata jsonb,
    created_at timestamp without time zone
);

CREATE TABLE public.oauth_consent (
    id text NOT NULL,
    client_id text NOT NULL,
    user_id text,
    reference_id text,
    resources text[],
    requested_user_info_claims text[],
    scopes text[] NOT NULL,
    created_at timestamp without time zone,
    updated_at timestamp without time zone
);

CREATE TABLE public.oauth_refresh_token (
    id text NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id text,
    user_id text NOT NULL,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    expires_at timestamp without time zone,
    created_at timestamp without time zone,
    revoked timestamp without time zone,
    rotated_at timestamp without time zone,
    rotation_replay_response text,
    rotation_replay_expires_at timestamp without time zone,
    auth_time timestamp without time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);

CREATE TABLE public.oauth_resource (
    id text NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    access_token_ttl integer,
    refresh_token_ttl integer,
    signing_algorithm text,
    signing_key_id text,
    allowed_scopes text[],
    custom_claims jsonb,
    dpop_bound_access_tokens_required boolean DEFAULT false,
    disabled boolean DEFAULT false,
    created_at timestamp without time zone,
    updated_at timestamp without time zone,
    policy_version integer DEFAULT 1,
    metadata jsonb
);

CREATE TABLE public.passkey (
    id text NOT NULL,
    name text,
    public_key text NOT NULL,
    user_id text NOT NULL,
    credential_id text NOT NULL,
    counter integer NOT NULL,
    device_type text NOT NULL,
    backed_up boolean NOT NULL,
    transports text,
    created_at timestamp without time zone DEFAULT now(),
    aaguid text
);

CREATE TABLE public.session (
    id text NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    token text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    ip_address text,
    user_agent text,
    user_id text NOT NULL
);

CREATE TABLE public."user" (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.verification (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public."AiAnalysis"
    ADD CONSTRAINT "AiAnalysis_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AiUsage"
    ADD CONSTRAINT "AiUsage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Answer"
    ADD CONSTRAINT "Answer_pkey" PRIMARY KEY ("inputHash");

ALTER TABLE ONLY public."AppSettings"
    ADD CONSTRAINT "AppSettings_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AskScope"
    ADD CONSTRAINT "AskScope_pkey" PRIMARY KEY ("askId", "scopeKind", "scopeKey");

ALTER TABLE ONLY public."Ask"
    ADD CONSTRAINT "Ask_inputHash_unique" UNIQUE ("inputHash");

ALTER TABLE ONLY public."Ask"
    ADD CONSTRAINT "Ask_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Cookbook"
    ADD CONSTRAINT "Cookbook_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."DataException"
    ADD CONSTRAINT "DataException_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Decision"
    ADD CONSTRAINT "Decision_pkey" PRIMARY KEY (id);

ALTER TABLE public."Decision"
    ADD CONSTRAINT "Decision_retired_link_shape_check" CHECK (((subject !~~ 'connection/%'::text) AND (NOT ((subject ~~ 'emailEvent:%'::text) AND (field = 'purchaseId'::text))) AND (NOT ((subject ~~ 'email:%'::text) AND (field = 'purchaseId'::text))) AND ((field !~~ 'link:%'::text) OR (split_part(field, ':'::text, 3) <> ''::text)))) NOT VALID;

ALTER TABLE ONLY public."DeviceAlertDelivery"
    ADD CONSTRAINT "DeviceAlertDelivery_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Drift"
    ADD CONSTRAINT "Drift_pkey" PRIMARY KEY ("scopeKind", "scopeKey");

ALTER TABLE ONLY public."EmailCandidateObservation"
    ADD CONSTRAINT "EmailCandidateObservation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EmailClassificationObservation"
    ADD CONSTRAINT "EmailClassificationObservation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EmailFinancialAssociation"
    ADD CONSTRAINT "EmailFinancialAssociation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EmailReadSnapshot"
    ADD CONSTRAINT "EmailReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."EmailRetrievalFailure"
    ADD CONSTRAINT "EmailRetrievalFailure_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EmailReview"
    ADD CONSTRAINT "EmailReview_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Email"
    ADD CONSTRAINT "Email_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EntityAttachment"
    ADD CONSTRAINT "EntityAttachment_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EntityEmbedding"
    ADD CONSTRAINT "EntityEmbedding_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EntityExternalId"
    ADD CONSTRAINT "EntityExternalId_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EntityLink"
    ADD CONSTRAINT "EntityLink_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Entity"
    ADD CONSTRAINT "Entity_id_kind_key" UNIQUE (id, kind);

ALTER TABLE ONLY public."Entity"
    ADD CONSTRAINT "Entity_id_shortcode_key" UNIQUE (id, shortcode);

ALTER TABLE ONLY public."Entity"
    ADD CONSTRAINT "Entity_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."EvidenceBinding"
    ADD CONSTRAINT "EvidenceBinding_pkey" PRIMARY KEY ("factKind", "factId", basis);

ALTER TABLE ONLY public."ExpenseAttribution"
    ADD CONSTRAINT "ExpenseAttribution_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ExpenseReadSnapshot"
    ADD CONSTRAINT "ExpenseReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."Expense"
    ADD CONSTRAINT "Expense_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ExternalSource"
    ADD CONSTRAINT "ExternalSource_pkey" PRIMARY KEY (slug);

ALTER TABLE ONLY public."FactKey"
    ADD CONSTRAINT "FactKey_pkey" PRIMARY KEY (key, "factKind", "factId");

ALTER TABLE ONLY public."FinancialAccount"
    ADD CONSTRAINT "FinancialAccount_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FinancialEvidenceAlias"
    ADD CONSTRAINT "FinancialEvidenceAlias_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FinancialTransactionAllocation"
    ADD CONSTRAINT "FinancialTransactionAllocation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FinancialTransaction"
    ADD CONSTRAINT "FinancialTransaction_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."GardenEntry"
    ADD CONSTRAINT "GardenEntry_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageDerivative"
    ADD CONSTRAINT "ImageDerivative_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageEvidence"
    ADD CONSTRAINT "ImageEvidence_inputHash_key" UNIQUE ("inputHash");

ALTER TABLE ONLY public."ImageEvidence"
    ADD CONSTRAINT "ImageEvidence_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageProcessingEvent"
    ADD CONSTRAINT "ImageProcessingEvent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageProcessingJob"
    ADD CONSTRAINT "ImageProcessingJob_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageProcessingOrphan"
    ADD CONSTRAINT "ImageProcessingOrphan_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageProcessingSubmissionJob"
    ADD CONSTRAINT "ImageProcessingSubmissionJob_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageProcessingSubmission"
    ADD CONSTRAINT "ImageProcessingSubmission_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImageSighting"
    ADD CONSTRAINT "ImageSighting_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Image"
    ADD CONSTRAINT "Image_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImportPreparedLine"
    ADD CONSTRAINT "ImportPreparedLine_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImportPreparedOrder"
    ADD CONSTRAINT "ImportPreparedOrder_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImportSourceClaim"
    ADD CONSTRAINT "ImportSourceClaim_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImportSourceOrder"
    ADD CONSTRAINT "ImportSourceOrder_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ImportSourceProduct"
    ADD CONSTRAINT "ImportSourceProduct_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Ingredient"
    ADD CONSTRAINT "Ingredient_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."InventoryEntry"
    ADD CONSTRAINT "InventoryEntry_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."InventoryReadSnapshot"
    ADD CONSTRAINT "InventoryReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."KeyRev"
    ADD CONSTRAINT "KeyRev_pkey" PRIMARY KEY (key);

ALTER TABLE ONLY public."LedgerParty"
    ADD CONSTRAINT "LedgerParty_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."LedgerSourceClaim"
    ADD CONSTRAINT "LedgerSourceClaim_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."LedgerTransfer"
    ADD CONSTRAINT "LedgerTransfer_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."LocationReadSnapshot"
    ADD CONSTRAINT "LocationReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."Location"
    ADD CONSTRAINT "Location_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MailHandlingReceipt"
    ADD CONSTRAINT "MailHandlingReceipt_key_key" UNIQUE (key);

ALTER TABLE ONLY public."MailHandlingReceipt"
    ADD CONSTRAINT "MailHandlingReceipt_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MailboxCursor"
    ADD CONSTRAINT "MailboxCursor_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ManualEntry"
    ADD CONSTRAINT "ManualEntry_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."McpToolCall"
    ADD CONSTRAINT "McpToolCall_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MealFoodEntry"
    ADD CONSTRAINT "MealFoodEntry_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MealRecipePortion"
    ADD CONSTRAINT "MealRecipePortion_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MealRecipe"
    ADD CONSTRAINT "MealRecipe_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Meal"
    ADD CONSTRAINT "Meal_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OrderMailAttachment"
    ADD CONSTRAINT "OrderMailAttachment_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OrderMailEvent"
    ADD CONSTRAINT "OrderMailEvent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OrderMail"
    ADD CONSTRAINT "OrderMail_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Pass"
    ADD CONSTRAINT "Pass_pkey" PRIMARY KEY (name, key);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PhotoInventoryEvidence"
    ADD CONSTRAINT "PhotoInventoryEvidence_fingerprint_key" UNIQUE (fingerprint);

ALTER TABLE ONLY public."PhotoInventoryEvidence"
    ADD CONSTRAINT "PhotoInventoryEvidence_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PhotoRunImage"
    ADD CONSTRAINT "PhotoRunImage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Plant"
    ADD CONSTRAINT "Plant_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Planting"
    ADD CONSTRAINT "Planting_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ProductCategory"
    ADD CONSTRAINT "ProductCategory_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ProductConversionCoverage"
    ADD CONSTRAINT "ProductConversionCoverage_pkey" PRIMARY KEY ("productId");

ALTER TABLE ONLY public."ProductReadSnapshot"
    ADD CONSTRAINT "ProductReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."ProductUnitMapping"
    ADD CONSTRAINT "ProductUnitMapping_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Product"
    ADD CONSTRAINT "Product_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ProjectReadSnapshot"
    ADD CONSTRAINT "ProjectReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."Project"
    ADD CONSTRAINT "Project_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PurchasePaymentEvidence"
    ADD CONSTRAINT "PurchasePaymentEvidence_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."QualitySnapshot"
    ADD CONSTRAINT "QualitySnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."RecipeSectionIngredient"
    ADD CONSTRAINT "RecipeSectionIngredient_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RecipeSection"
    ADD CONSTRAINT "RecipeSection_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Recipe"
    ADD CONSTRAINT "Recipe_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RecordKey"
    ADD CONSTRAINT "RecordKey_pkey" PRIMARY KEY ("scopeKind", "scopeKey", entity, "naturalKey");

ALTER TABLE ONLY public."RunControlEvent"
    ADD CONSTRAINT "RunControlEvent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RunOperation"
    ADD CONSTRAINT "RunOperation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RunPushRegistration"
    ADD CONSTRAINT "RunPushRegistration_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RunStep"
    ADD CONSTRAINT "RunStep_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ScopeDep"
    ADD CONSTRAINT "ScopeDep_pkey" PRIMARY KEY ("scopeKind", "scopeKey", key);

ALTER TABLE ONLY public."ScopeDirty"
    ADD CONSTRAINT "ScopeDirty_pkey" PRIMARY KEY ("scopeKind", "scopeKey");

ALTER TABLE ONLY public."ScopeState"
    ADD CONSTRAINT "ScopeState_pkey" PRIMARY KEY ("scopeKind", "scopeKey");

ALTER TABLE ONLY public."SearchDocument"
    ADD CONSTRAINT "SearchDocument_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ShipmentIdentityLock"
    ADD CONSTRAINT "ShipmentIdentityLock_pkey" PRIMARY KEY (key);

ALTER TABLE ONLY public."ShipmentObservationCapture"
    ADD CONSTRAINT "ShipmentObservationCapture_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ShipmentObservation"
    ADD CONSTRAINT "ShipmentObservation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ShipmentPackageObservation"
    ADD CONSTRAINT "ShipmentPackageObservation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ShipmentReadSnapshot"
    ADD CONSTRAINT "ShipmentReadSnapshot_pkey" PRIMARY KEY ("entityId");

ALTER TABLE ONLY public."ShipmentSourceCapture"
    ADD CONSTRAINT "ShipmentSourceCapture_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ShipmentSourcePackage"
    ADD CONSTRAINT "ShipmentSourcePackage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Shipment"
    ADD CONSTRAINT "Shipment_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."SourceObservationAnnotation"
    ADD CONSTRAINT "SourceObservationAnnotation_pkey" PRIMARY KEY ("observationId");

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."SourceTransactionRecord"
    ADD CONSTRAINT "SourceTransactionRecord_id_occurrence_key" UNIQUE (id, "occurrenceId");

ALTER TABLE ONLY public."SourceTransactionRecord"
    ADD CONSTRAINT "SourceTransactionRecord_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."SpendingCategory"
    ADD CONSTRAINT "SpendingCategory_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Suggestion"
    ADD CONSTRAINT "Suggestion_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Task"
    ADD CONSTRAINT "Task_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TransactionImport"
    ADD CONSTRAINT "TransactionImport_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."UpcLookupCache"
    ADD CONSTRAINT "UpcLookupCache_pkey" PRIMARY KEY (upc);

ALTER TABLE ONLY public."VendorAccount"
    ADD CONSTRAINT "VendorAccount_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Vendor"
    ADD CONSTRAINT "Vendor_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.apikey
    ADD CONSTRAINT apikey_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.jwks
    ADD CONSTRAINT jwks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_access_token
    ADD CONSTRAINT oauth_access_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_access_token
    ADD CONSTRAINT oauth_access_token_token_unique UNIQUE (token);

ALTER TABLE ONLY public.oauth_client_assertion
    ADD CONSTRAINT oauth_client_assertion_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_client
    ADD CONSTRAINT oauth_client_client_id_unique UNIQUE (client_id);

ALTER TABLE ONLY public.oauth_client
    ADD CONSTRAINT oauth_client_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_consent
    ADD CONSTRAINT oauth_consent_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_token_unique UNIQUE (token);

ALTER TABLE ONLY public.oauth_resource
    ADD CONSTRAINT oauth_resource_identifier_unique UNIQUE (identifier);

ALTER TABLE ONLY public.oauth_resource
    ADD CONSTRAINT oauth_resource_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.passkey
    ADD CONSTRAINT passkey_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_token_unique UNIQUE (token);

ALTER TABLE ONLY public."user"
    ADD CONSTRAINT user_email_unique UNIQUE (email);

ALTER TABLE ONLY public."user"
    ADD CONSTRAINT user_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.verification
    ADD CONSTRAINT verification_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX "AiAnalysis_active_key" ON public."AiAnalysis" USING btree ("entityKind", "entityId", feature, model, "promptVersion", "inputFingerprint", COALESCE(provider, ''::text), COALESCE("resultSchemaRevision", 0)) WHERE ("deletedAt" IS NULL);

CREATE INDEX "AiAnalysis_entity_idx" ON public."AiAnalysis" USING btree ("entityKind", "entityId");

CREATE INDEX "AiAnalysis_feature_idx" ON public."AiAnalysis" USING btree (feature);

CREATE INDEX "AiUsage_createdAt_idx" ON public."AiUsage" USING btree ("createdAt");

CREATE INDEX "AiUsage_entity_idx" ON public."AiUsage" USING btree ("entityKind", "entityId");

CREATE INDEX "AiUsage_feature_createdAt_idx" ON public."AiUsage" USING btree (feature, "createdAt" DESC NULLS LAST);

CREATE INDEX "AiUsage_job_idx" ON public."AiUsage" USING btree ("jobKind", "jobId");

CREATE INDEX "AiUsage_model_createdAt_idx" ON public."AiUsage" USING btree (model, "createdAt" DESC NULLS LAST);

CREATE INDEX "AiUsage_run_idx" ON public."AiUsage" USING btree ("runId");

CREATE INDEX "Answer_feature_idx" ON public."Answer" USING btree (feature, "createdAt");

CREATE INDEX "AskScope_run_idx" ON public."AskScope" USING btree ("runId");

CREATE INDEX "AskScope_scope_idx" ON public."AskScope" USING btree ("scopeKind", "scopeKey");

CREATE INDEX "Ask_answeredAt_idx" ON public."Ask" USING btree ("answeredAt" DESC NULLS LAST) WHERE ("answeredAt" IS NOT NULL);

CREATE INDEX "Ask_claim_idx" ON public."Ask" USING btree (state, "availableAt");

CREATE INDEX "Ask_held_idx" ON public."Ask" USING btree ("claimPartition") WHERE ("claimToken" IS NOT NULL);

CREATE INDEX "Ask_queued_idx" ON public."Ask" USING btree ("availableAt", "createdAt") WHERE ((state = 'queued'::text) AND (NOT hosted) AND (executor IS NULL) AND ("cancelledAt" IS NULL));

CREATE INDEX "Ask_sent_deadline_idx" ON public."Ask" USING btree ("claimDeadline") WHERE (state = 'sent'::text);

CREATE INDEX "Ask_stuck_id_idx" ON public."Ask" USING btree (id) WHERE (("cancelledAt" IS NULL) AND ((state = 'unknown'::text) OR ((state = 'queued'::text) AND (attempts >= "maxAttempts"))));

CREATE INDEX "Ask_work_open_idx" ON public."Ask" USING btree (state, "availableAt", id) WHERE (("cancelledAt" IS NULL) AND (state = ANY (ARRAY['queued'::text, 'sent'::text, 'unknown'::text])));

CREATE INDEX "AuditLog_createdAt_id_idx" ON public."AuditLog" USING btree ("createdAt" DESC, id DESC);

CREATE INDEX "AuditLog_entityKind_entityId_createdAt_idx" ON public."AuditLog" USING btree ("entityKind", "entityId", "createdAt" DESC NULLS LAST);

CREATE INDEX "AuditLog_kernel_createdAt_idx" ON public."AuditLog" USING btree ("createdAt" DESC NULLS LAST) WHERE (provenance IS NOT NULL);

CREATE INDEX "AuditLog_runId_entityKind_idx" ON public."AuditLog" USING btree ("runId", "entityKind") WHERE ("runId" IS NOT NULL);

CREATE INDEX "Cookbook_createdAt_idx" ON public."Cookbook" USING btree ("createdAt");

CREATE INDEX "Cookbook_name_gin_idx" ON public."Cookbook" USING gin (name public.gin_trgm_ops) WITH (fastupdate=off);

CREATE UNIQUE INDEX "Cookbook_name_key" ON public."Cookbook" USING btree (name) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Cookbook_productId_idx" ON public."Cookbook" USING btree ("productId");

CREATE UNIQUE INDEX "Cookbook_shortcode_unique" ON public."Cookbook" USING btree (shortcode);

CREATE UNIQUE INDEX "DataException_entity_check_key" ON public."DataException" USING btree ("entityId", "check");

CREATE INDEX "Decision_allocation_transaction_idx" ON public."Decision" USING btree (channel, (((value -> 'values'::text) ->> 'transactionId'::text))) WHERE ((value #>> '{table}'::text[]) = 'FinancialTransactionAllocation'::text);

CREATE INDEX "Decision_email_link_original_idx" ON public."Decision" USING btree (((value ->> 'originalId'::text))) WHERE ((channel = 'assignment'::text) AND (subject ~~ 'email:%'::text) AND (field ~~ 'link:%'::text));

CREATE INDEX "Decision_email_link_purchase_idx" ON public."Decision" USING btree ((
CASE
    WHEN (field ~~ 'link:%'::text) THEN (split_part(field, ':'::text, 2))::uuid
    ELSE NULL::uuid
END)) WHERE ((channel = 'assignment'::text) AND (subject ~~ 'email:%'::text) AND (field ~~ 'link:%'::text));

CREATE INDEX "Decision_link_event_idx" ON public."Decision" USING btree (((value ->> 'eventId'::text))) WHERE (field ~~ 'link:%'::text);

CREATE INDEX "Decision_other_idx" ON public."Decision" USING btree (other);

CREATE INDEX "Decision_slot_idx" ON public."Decision" USING btree (subject, channel, slot, at DESC NULLS LAST, id DESC NULLS LAST);

CREATE UNIQUE INDEX "DeviceAlertDelivery_device_creation_key" ON public."DeviceAlertDelivery" USING btree ("deviceId", "creationKey");

CREATE INDEX "DeviceAlertDelivery_pending_idx" ON public."DeviceAlertDelivery" USING btree ("availableAt") WHERE ("acceptedAt" IS NULL);

CREATE UNIQUE INDEX "Device_installationId_key" ON public."Device" USING btree ("installationId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "Device_ledgerPartyId_idx" ON public."Device" USING btree ("ledgerPartyId");

CREATE INDEX "Device_productId_idx" ON public."Device" USING btree ("productId");

CREATE UNIQUE INDEX "Device_shortcode_unique" ON public."Device" USING btree (shortcode);

CREATE INDEX "EmailCandidateObservation_email_idx" ON public."EmailCandidateObservation" USING btree ("emailId");

CREATE INDEX "EmailClassificationObservation_email_idx" ON public."EmailClassificationObservation" USING btree ("emailId");

CREATE INDEX "EmailClassificationObservation_evaluation_idx" ON public."EmailClassificationObservation" USING btree ("evaluationId");

CREATE UNIQUE INDEX "EmailFinancialAssociation_email_evidence_transaction_key" ON public."EmailFinancialAssociation" USING btree ("emailId", "evidenceChecksum", "transactionId");

CREATE INDEX "EmailFinancialAssociation_transaction_idx" ON public."EmailFinancialAssociation" USING btree ("transactionId");

CREATE INDEX "EmailReadSnapshot_facts_gin_idx" ON public."EmailReadSnapshot" USING gin ((("relationshipFacts" -> 'facts'::text)) jsonb_path_ops);

CREATE INDEX "EmailRetrievalFailure_email_idx" ON public."EmailRetrievalFailure" USING btree ("emailId");

CREATE INDEX "EmailReview_email_idx" ON public."EmailReview" USING btree ("emailId", "createdAt" DESC NULLS LAST);

CREATE UNIQUE INDEX "EmailReview_operation_key" ON public."EmailReview" USING btree ("subjectId", "operationId");

CREATE INDEX "EmailReview_original_idx" ON public."EmailReview" USING btree ("originalId") WHERE ("emailId" IS NULL);

CREATE INDEX "Email_ledgerPartyId_receivedAt_idx" ON public."Email" USING btree ("ledgerPartyId", "receivedAt" DESC NULLS LAST);

CREATE INDEX "Email_live_id_idx" ON public."Email" USING btree (id) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Email_mailbox_message_key" ON public."Email" USING btree ("ledgerPartyId", provider, "mailboxId", "messageId");

CREATE INDEX "Email_orderMailId_idx" ON public."Email" USING btree ("orderMailId");

CREATE UNIQUE INDEX "Email_orderMailId_key" ON public."Email" USING btree ("orderMailId") WHERE ("orderMailId" IS NOT NULL);

CREATE INDEX "Email_pending_idx" ON public."Email" USING btree ("ledgerPartyId", "mailboxId", status);

CREATE INDEX "Email_pending_relevance_shortcode_idx" ON public."Email" USING btree (shortcode) WHERE (("deletedAt" IS NULL) AND ((classification IS NULL) OR (classification = 'uncertain'::text)));

CREATE INDEX "Email_runId_idx" ON public."Email" USING btree ("runId");

CREATE INDEX "Email_sender_address_idx" ON public."Email" USING btree (lower(TRIM(BOTH FROM COALESCE("substring"(sender, '<([^>]+)>'::text), sender)))) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Email_shortcode_unique" ON public."Email" USING btree (shortcode);

CREATE INDEX "Email_source_key_idx" ON public."Email" USING btree ("ledgerPartyId", (((((provider || ':'::text) || "mailboxId") || ':'::text) || "messageId")));

CREATE UNIQUE INDEX "EntityAttachment_entity_idempotency_key" ON public."EntityAttachment" USING btree ("entityId", "idempotencyKey") WHERE (("idempotencyKey" IS NOT NULL) AND ("deletedAt" IS NULL));

CREATE UNIQUE INDEX "EntityAttachment_entity_image_key" ON public."EntityAttachment" USING btree ("entityId", "imageId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "EntityAttachment_entity_order_idx" ON public."EntityAttachment" USING btree ("entityId", "sortOrder");

CREATE UNIQUE INDEX "EntityAttachment_entity_singular_role_key" ON public."EntityAttachment" USING btree ("entityId", role) WHERE ((role = ANY (ARRAY['cover'::text, 'logo'::text])) AND ("deletedAt" IS NULL));

CREATE INDEX "EntityAttachment_imageId_idx" ON public."EntityAttachment" USING btree ("imageId");

CREATE INDEX "EntityEmbedding_cleanup_idx" ON public."EntityEmbedding" USING btree (id) WHERE (("deletionId" IS NULL) AND (("deletedAt" IS NOT NULL) OR ("artifactState" = ANY (ARRAY['retired'::text, 'failed'::text]))) AND ("artifactState" <> 'selected'::text));

CREATE INDEX "EntityEmbedding_entity_idx" ON public."EntityEmbedding" USING btree ("entityKind", "entityId");

CREATE UNIQUE INDEX "EntityEmbedding_entity_model_key" ON public."EntityEmbedding" USING btree ("entityKind", "entityId", provider, model, dimensions) WHERE (("deletedAt" IS NULL) AND ("artifactState" = 'selected'::text));

CREATE UNIQUE INDEX "EntityEmbedding_one_submission_key" ON public."EntityEmbedding" USING btree ("entityKind", "entityId", provider, model, dimensions) WHERE ("artifactState" = ANY (ARRAY['prepared'::text, 'submitting'::text, 'submitted'::text]));

CREATE INDEX "EntityExternalId_entityId_idx" ON public."EntityExternalId" USING btree ("entityId");

CREATE UNIQUE INDEX "EntityExternalId_entity_source_kind_primary_key" ON public."EntityExternalId" USING btree ("entityId", source, kind) WHERE ("isPrimary" AND ("deletedAt" IS NULL));

CREATE UNIQUE INDEX "EntityExternalId_source_kind_externalId_key" ON public."EntityExternalId" USING btree (source, kind, "externalId") WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "EntityLink_kind_from_to_key" ON public."EntityLink" USING btree (kind, "fromEntityId", "toEntityId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "EntityLink_to_kind_idx" ON public."EntityLink" USING btree ("toEntityId", kind) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Entity_mergedIntoId_idx" ON public."Entity" USING btree ("mergedIntoId");

CREATE UNIQUE INDEX "Entity_shortcode_unique" ON public."Entity" USING btree (shortcode);

CREATE INDEX "EvidenceBinding_event_idx" ON public."EvidenceBinding" USING btree ("eventKey");

CREATE INDEX "EvidenceBinding_scope_idx" ON public."EvidenceBinding" USING btree ("scopeKind", "scopeKey");

CREATE INDEX "ExpenseAttribution_expenseId_idx" ON public."ExpenseAttribution" USING btree ("expenseId");

CREATE UNIQUE INDEX "ExpenseAttribution_expenseId_role_ledgerPartyId_key" ON public."ExpenseAttribution" USING btree ("expenseId", role, "ledgerPartyId") WHERE (("deletedAt" IS NULL) AND ("ledgerPartyId" IS NOT NULL));

CREATE UNIQUE INDEX "ExpenseAttribution_expenseId_role_unattributed_key" ON public."ExpenseAttribution" USING btree ("expenseId", role) WHERE (("deletedAt" IS NULL) AND ("ledgerPartyId" IS NULL));

CREATE INDEX "ExpenseAttribution_ledgerPartyId_idx" ON public."ExpenseAttribution" USING btree ("ledgerPartyId");

CREATE INDEX "Expense_bookingTransactionCode_idx" ON public."Expense" USING btree ("bookingTransactionCode");

CREATE INDEX "Expense_costType_idx" ON public."Expense" USING btree ("costType");

CREATE INDEX "Expense_date_idx" ON public."Expense" USING btree (date);

CREATE INDEX "Expense_lineKind_idx" ON public."Expense" USING btree ("lineKind");

CREATE INDEX "Expense_name_gin_idx" ON public."Expense" USING gin (name public.gin_trgm_ops) WITH (fastupdate=off);

CREATE INDEX "Expense_productId_idx" ON public."Expense" USING btree ("productId");

CREATE INDEX "Expense_projectId_idx" ON public."Expense" USING btree ("projectId");

CREATE INDEX "Expense_purchaseId_idx" ON public."Expense" USING btree ("purchaseId");

CREATE UNIQUE INDEX "Expense_shortcode_unique" ON public."Expense" USING btree (shortcode);

CREATE INDEX "Expense_spendingCategoryId_idx" ON public."Expense" USING btree ("spendingCategoryId");

CREATE UNIQUE INDEX "ExternalSource_vendor_issuer_key" ON public."ExternalSource" USING btree ("vendorId") WHERE issuer;

CREATE INDEX "FactKey_fact_idx" ON public."FactKey" USING btree ("factKind", "factId");

CREATE INDEX "FinancialAccount_ledgerPartyId_idx" ON public."FinancialAccount" USING btree ("ledgerPartyId");

CREATE INDEX "FinancialAccount_name_idx" ON public."FinancialAccount" USING btree (name);

CREATE INDEX "FinancialAccount_primaryCardholderId_idx" ON public."FinancialAccount" USING btree ("primaryCardholderId");

CREATE INDEX "FinancialAccount_providerVendorId_ledgerPartyId_idx" ON public."FinancialAccount" USING btree ("providerVendorId", "ledgerPartyId");

CREATE UNIQUE INDEX "FinancialAccount_shortcode_unique" ON public."FinancialAccount" USING btree (shortcode);

CREATE INDEX "FinancialEvidenceAlias_historical_transaction_idx" ON public."FinancialEvidenceAlias" USING btree ("historicalTransactionId");

CREATE UNIQUE INDEX "FinancialEvidenceAlias_live_manual_reference_key" ON public."FinancialEvidenceAlias" USING btree (source, value) WHERE ((kind = 'transaction_ref'::text) AND ("deletedAt" IS NULL) AND ((provenance ->> 'kind'::text) = 'explicit_transaction_reference'::text));

CREATE INDEX "FinancialEvidenceAlias_lookup_idx" ON public."FinancialEvidenceAlias" USING btree (source, value);

CREATE INDEX "FinancialEvidenceAlias_observation_idx" ON public."FinancialEvidenceAlias" USING btree ("observationId");

CREATE UNIQUE INDEX "FinancialEvidenceAlias_observation_kind_key" ON public."FinancialEvidenceAlias" USING btree ("observationId", kind) WHERE (kind = ANY (ARRAY['externalId'::text, 'legacyExternalId'::text, 'legacyReference'::text, 'chargeKey'::text]));

CREATE INDEX "FinancialEvidenceAlias_occurrence_idx" ON public."FinancialEvidenceAlias" USING btree ("occurrenceId");

CREATE UNIQUE INDEX "FinancialEvidenceAlias_provenance_key" ON public."FinancialEvidenceAlias" USING btree ("provenanceKey");

CREATE INDEX "FinancialTransactionAllocation_purchaseId_idx" ON public."FinancialTransactionAllocation" USING btree ("purchaseId");

CREATE INDEX "FinancialTransactionAllocation_transactionId_idx" ON public."FinancialTransactionAllocation" USING btree ("transactionId");

CREATE UNIQUE INDEX "FinancialTransactionAllocation_transactionId_purchaseId_key" ON public."FinancialTransactionAllocation" USING btree ("transactionId", "purchaseId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "FinancialTransaction_accountId_idx" ON public."FinancialTransaction" USING btree ("accountId");

CREATE INDEX "FinancialTransaction_accountId_postedDate_idx" ON public."FinancialTransaction" USING btree ("accountId", "postedDate") WHERE ("deletedAt" IS NULL);

CREATE INDEX "FinancialTransaction_accountId_transactionDate_idx" ON public."FinancialTransaction" USING btree ("accountId", "transactionDate") WHERE ("deletedAt" IS NULL);

CREATE INDEX "FinancialTransaction_amount_day_idx" ON public."FinancialTransaction" USING btree (((((abs("amountMinor"))::text || ':'::text) || ((COALESCE("transactionDate", "postedDate") - '1970-01-01'::date))::text)));

CREATE INDEX "FinancialTransaction_kind_idx" ON public."FinancialTransaction" USING btree (kind);

CREATE INDEX "FinancialTransaction_ledgerTransferId_idx" ON public."FinancialTransaction" USING btree ("ledgerTransferId");

CREATE UNIQUE INDEX "FinancialTransaction_ledgerTransferId_negative_evidence_key" ON public."FinancialTransaction" USING btree ("ledgerTransferId") WHERE (("deletedAt" IS NULL) AND ("ledgerTransferId" IS NOT NULL) AND ("amountMinor" < 0));

CREATE UNIQUE INDEX "FinancialTransaction_ledgerTransferId_positive_evidence_key" ON public."FinancialTransaction" USING btree ("ledgerTransferId") WHERE (("deletedAt" IS NULL) AND ("ledgerTransferId" IS NOT NULL) AND ("amountMinor" > 0));

CREATE INDEX "FinancialTransaction_postedDate_idx" ON public."FinancialTransaction" USING btree ("postedDate");

CREATE UNIQUE INDEX "FinancialTransaction_shortcode_unique" ON public."FinancialTransaction" USING btree (shortcode);

CREATE INDEX "FinancialTransaction_spendingCategoryId_idx" ON public."FinancialTransaction" USING btree ("spendingCategoryId");

CREATE INDEX "FinancialTransaction_status_idx" ON public."FinancialTransaction" USING btree (status);

CREATE INDEX "FinancialTransaction_transactionDate_idx" ON public."FinancialTransaction" USING btree ("transactionDate");

CREATE INDEX "GardenEntry_locationId_idx" ON public."GardenEntry" USING btree ("locationId");

CREATE INDEX "GardenEntry_observedOn_idx" ON public."GardenEntry" USING btree ("observedOn");

CREATE UNIQUE INDEX "GardenEntry_shortcode_unique" ON public."GardenEntry" USING btree (shortcode);

CREATE INDEX "ImageDerivative_image_idx" ON public."ImageDerivative" USING btree ("imageId");

CREATE UNIQUE INDEX "ImageDerivative_image_purpose_source_revision_key" ON public."ImageDerivative" USING btree ("imageId", purpose, "sourceContentHash", "processorRevision");

CREATE INDEX "ImageDerivative_status_idx" ON public."ImageDerivative" USING btree (status);

CREATE UNIQUE INDEX "ImageDerivative_storage_key_key" ON public."ImageDerivative" USING btree (key);

CREATE UNIQUE INDEX "ImageProcessingEvent_job_event_key" ON public."ImageProcessingEvent" USING btree ("jobId", "eventKey");

CREATE INDEX "ImageProcessingEvent_job_time_idx" ON public."ImageProcessingEvent" USING btree ("jobId", "occurredAt", id);

CREATE INDEX "ImageProcessingEvent_prune_idx" ON public."ImageProcessingEvent" USING btree ("occurredAt", id) WHERE (event <> 'image.answer'::text);

CREATE UNIQUE INDEX "ImageProcessingJob_current_step_key" ON public."ImageProcessingJob" USING btree ("imageId", kind) WHERE (("supersededAt" IS NULL) AND ("deletedAt" IS NULL));

CREATE INDEX "ImageProcessingJob_derivativeId_idx" ON public."ImageProcessingJob" USING btree ("derivativeId");

CREATE INDEX "ImageProcessingJob_imageId_createdAt_idx" ON public."ImageProcessingJob" USING btree ("imageId", "createdAt" DESC NULLS LAST);

CREATE INDEX "ImageProcessingJob_open_idx" ON public."ImageProcessingJob" USING btree (lane, "runAt") WHERE (state = 'pending'::text);

CREATE INDEX "ImageProcessingJob_runId_idx" ON public."ImageProcessingJob" USING btree ("runId");

CREATE UNIQUE INDEX "ImageProcessingJob_shortcode_unique" ON public."ImageProcessingJob" USING btree (shortcode);

CREATE INDEX "ImageProcessingJob_submissionId_idx" ON public."ImageProcessingJob" USING btree ("submissionId");

CREATE INDEX "ImageProcessingOrphan_createdAt_idx" ON public."ImageProcessingOrphan" USING btree ("createdAt");

CREATE UNIQUE INDEX "ImageProcessingOrphan_key_key" ON public."ImageProcessingOrphan" USING btree (key);

CREATE UNIQUE INDEX "ImageProcessingSubmissionJob_membership_key" ON public."ImageProcessingSubmissionJob" USING btree ("submissionId", "jobId");

CREATE UNIQUE INDEX "ImageProcessingSubmission_publicId_key" ON public."ImageProcessingSubmission" USING btree ("publicId");

CREATE INDEX "ImageSighting_deviceId_idx" ON public."ImageSighting" USING btree ("deviceId");

CREATE INDEX "ImageSighting_imageId_idx" ON public."ImageSighting" USING btree ("imageId");

CREATE UNIQUE INDEX "ImageSighting_image_party_asset_key" ON public."ImageSighting" USING btree ("imageId", "ledgerPartyId", "assetKey");

CREATE INDEX "ImageSighting_ledgerPartyId_idx" ON public."ImageSighting" USING btree ("ledgerPartyId");

CREATE INDEX "Image_capturedByPartyId_idx" ON public."Image" USING btree ("capturedByPartyId");

CREATE INDEX "Image_createdAt_idx" ON public."Image" USING btree ("createdAt");

CREATE UNIQUE INDEX "Image_key_key" ON public."Image" USING btree (key) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Image_shortcode_unique" ON public."Image" USING btree (shortcode);

CREATE INDEX "Image_status_idx" ON public."Image" USING btree (status);

CREATE UNIQUE INDEX "ImportPreparedLine_order_position_key" ON public."ImportPreparedLine" USING btree ("preparedOrderId", "position");

CREATE UNIQUE INDEX "ImportPreparedLine_order_stable_line_key" ON public."ImportPreparedLine" USING btree ("preparedOrderId", "stableLineId");

CREATE INDEX "ImportPreparedOrder_prepare_operation_idx" ON public."ImportPreparedOrder" USING btree ("runId", "prepareOperationId");

CREATE UNIQUE INDEX "ImportPreparedOrder_run_item_operation_key" ON public."ImportPreparedOrder" USING btree ("runId", "itemOperationId");

CREATE UNIQUE INDEX "ImportPreparedOrder_run_stable_order_key" ON public."ImportPreparedOrder" USING btree ("runId", "stableOrderId");

CREATE INDEX "ImportSourceClaim_canonical_idx" ON public."ImportSourceClaim" USING btree ("canonicalClaimId");

CREATE UNIQUE INDEX "ImportSourceClaim_source_key" ON public."ImportSourceClaim" USING btree ("ledgerPartyId", kind, "externalKey");

CREATE INDEX "ImportSourceOrder_acceptedObservation_idx" ON public."ImportSourceOrder" USING btree ("acceptedObservationId");

CREATE INDEX "ImportSourceOrder_purchase_idx" ON public."ImportSourceOrder" USING btree ("purchaseId");

CREATE UNIQUE INDEX "ImportSourceOrder_source_order_key" ON public."ImportSourceOrder" USING btree ("sourceClaimId", "orderKey") WHERE ("purchaseId" IS NOT NULL);

CREATE INDEX "ImportSourceProduct_product_idx" ON public."ImportSourceProduct" USING btree ("productId");

CREATE UNIQUE INDEX "ImportSourceProduct_sourceOrder_line_key" ON public."ImportSourceProduct" USING btree ("sourceOrderId", "lineIndex");

CREATE INDEX "Ingredient_createdAt_idx" ON public."Ingredient" USING btree ("createdAt");

CREATE INDEX "Ingredient_name_active_idx" ON public."Ingredient" USING btree (name) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Ingredient_name_gin_idx" ON public."Ingredient" USING gin (name public.gin_trgm_ops) WITH (fastupdate=off);

CREATE UNIQUE INDEX "Ingredient_name_key" ON public."Ingredient" USING btree (lower(name)) WHERE (("deletedAt" IS NULL) AND ("recipeId" IS NULL));

CREATE INDEX "Ingredient_recipeId_idx" ON public."Ingredient" USING btree ("recipeId");

CREATE UNIQUE INDEX "Ingredient_recipeId_key" ON public."Ingredient" USING btree ("recipeId") WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Ingredient_shortcode_unique" ON public."Ingredient" USING btree (shortcode);

CREATE INDEX "InventoryEntry_createdAt_idx" ON public."InventoryEntry" USING btree ("createdAt");

CREATE INDEX "InventoryEntry_locationId_idx" ON public."InventoryEntry" USING btree ("locationId");

CREATE INDEX "InventoryEntry_owner_idx" ON public."InventoryEntry" USING btree ("ownerLedgerPartyId");

CREATE INDEX "InventoryEntry_productId_idx" ON public."InventoryEntry" USING btree ("productId");

CREATE UNIQUE INDEX "InventoryEntry_productId_locationId_key" ON public."InventoryEntry" USING btree ("productId", "locationId", placement, "ownershipMode", COALESCE("ownerLedgerPartyId", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "InventoryEntry_shortcode_unique" ON public."InventoryEntry" USING btree (shortcode);

CREATE UNIQUE INDEX "LedgerParty_household_singleton_key" ON public."LedgerParty" USING btree (kind) WHERE (("deletedAt" IS NULL) AND (kind = 'household'::text));

CREATE INDEX "LedgerParty_kind_idx" ON public."LedgerParty" USING btree (kind);

CREATE UNIQUE INDEX "LedgerParty_member_user_key" ON public."LedgerParty" USING btree ("userId") WHERE (("deletedAt" IS NULL) AND ("userId" IS NOT NULL));

CREATE UNIQUE INDEX "LedgerParty_shortcode_unique" ON public."LedgerParty" USING btree (shortcode);

CREATE INDEX "LedgerSourceClaim_expenseId_idx" ON public."LedgerSourceClaim" USING btree ("expenseId");

CREATE INDEX "LedgerSourceClaim_ledgerTransferId_idx" ON public."LedgerSourceClaim" USING btree ("ledgerTransferId");

CREATE UNIQUE INDEX "LedgerSourceClaim_source_sourceKey_key" ON public."LedgerSourceClaim" USING btree (source, "sourceKey");

CREATE INDEX "LedgerTransfer_date_idx" ON public."LedgerTransfer" USING btree (date);

CREATE INDEX "LedgerTransfer_fromPartyId_idx" ON public."LedgerTransfer" USING btree ("fromPartyId");

CREATE UNIQUE INDEX "LedgerTransfer_shortcode_unique" ON public."LedgerTransfer" USING btree (shortcode);

CREATE INDEX "LedgerTransfer_toPartyId_idx" ON public."LedgerTransfer" USING btree ("toPartyId");

CREATE INDEX "Location_createdAt_idx" ON public."Location" USING btree ("createdAt");

CREATE INDEX "Location_lastBulkInventory_idx" ON public."Location" USING btree ("lastBulkInventory");

CREATE INDEX "Location_name_active_idx" ON public."Location" USING btree (name) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Location_name_gin_idx" ON public."Location" USING gin (name public.gin_trgm_ops) WITH (fastupdate=off);

CREATE INDEX "Location_name_idx" ON public."Location" USING btree (name);

CREATE UNIQUE INDEX "Location_name_key" ON public."Location" USING btree (lower(name)) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Location_parentId_idx" ON public."Location" USING btree ("parentId");

CREATE INDEX "Location_productId_idx" ON public."Location" USING btree ("productId");

CREATE UNIQUE INDEX "Location_shortcode_unique" ON public."Location" USING btree (shortcode);

CREATE INDEX "Location_tags_idx" ON public."Location" USING gin (tags);

CREATE INDEX "Location_type_active_idx" ON public."Location" USING btree (type) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Location_type_name_idx" ON public."Location" USING btree (type, name);

CREATE UNIQUE INDEX "MailboxCursor_party_provider_mailbox_key" ON public."MailboxCursor" USING btree ("ledgerPartyId", provider, "mailboxId");

CREATE INDEX "ManualEntry_allocation_transaction_idx" ON public."ManualEntry" USING btree ((((payload -> 'values'::text) ->> 'transactionId'::text))) WHERE ((payload #>> '{table}'::text[]) = 'FinancialTransactionAllocation'::text);

CREATE INDEX "McpToolCall_occurredAt_idx" ON public."McpToolCall" USING btree ("occurredAt");

CREATE INDEX "McpToolCall_runId_idx" ON public."McpToolCall" USING btree ("runId") WHERE ("runId" IS NOT NULL);

CREATE INDEX "MealFoodEntry_ingredientId_idx" ON public."MealFoodEntry" USING btree ("ingredientId");

CREATE INDEX "MealFoodEntry_ledgerPartyId_idx" ON public."MealFoodEntry" USING btree ("ledgerPartyId");

CREATE INDEX "MealFoodEntry_mealId_idx" ON public."MealFoodEntry" USING btree ("mealId");

CREATE INDEX "MealFoodEntry_productId_idx" ON public."MealFoodEntry" USING btree ("productId");

CREATE INDEX "MealRecipePortion_ledgerPartyId_idx" ON public."MealRecipePortion" USING btree ("ledgerPartyId");

CREATE UNIQUE INDEX "MealRecipePortion_live_source_target_eater_key" ON public."MealRecipePortion" USING btree ("mealRecipeId", "mealId", "ledgerPartyId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "MealRecipePortion_mealId_idx" ON public."MealRecipePortion" USING btree ("mealId");

CREATE INDEX "MealRecipePortion_mealRecipeId_idx" ON public."MealRecipePortion" USING btree ("mealRecipeId");

CREATE INDEX "MealRecipe_mealId_idx" ON public."MealRecipe" USING btree ("mealId");

CREATE INDEX "MealRecipe_recipeId_idx" ON public."MealRecipe" USING btree ("recipeId");

CREATE INDEX "Meal_date_active_idx" ON public."Meal" USING btree (date) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Meal_shortcode_unique" ON public."Meal" USING btree (shortcode);

CREATE UNIQUE INDEX "OrderMailAttachment_provider_key" ON public."OrderMailAttachment" USING btree ("orderMailId", "providerAttachmentId");

CREATE INDEX "OrderMailEvent_order_idx" ON public."OrderMailEvent" USING btree ("orderId");

CREATE UNIQUE INDEX "OrderMailEvent_source_key" ON public."OrderMailEvent" USING btree ("orderMailId", "sourceKey");

CREATE INDEX "Pass_claim_idx" ON public."Pass" USING btree ("availableAt") WHERE (("doneAt" IS NULL) AND ("cancelledAt" IS NULL));

CREATE INDEX "Pass_doneAt_idx" ON public."Pass" USING btree ("doneAt" DESC NULLS LAST) WHERE (("doneAt" IS NOT NULL) AND (name <> 'mail.check'::text));

CREATE INDEX "Pass_name_updatedAt_hist_idx" ON public."Pass" USING btree (name, "updatedAt" DESC NULLS LAST) WHERE (jsonb_array_length("durationHistory") > 0);

CREATE INDEX "PhotoGroupProposal_location_idx" ON public."PhotoGroupProposal" USING btree ("inventoryLocationId");

CREATE INDEX "PhotoGroupProposal_product_idx" ON public."PhotoGroupProposal" USING btree ("productId");

CREATE UNIQUE INDEX "PhotoGroupProposal_run_group_key" ON public."PhotoGroupProposal" USING btree ("runId", "groupKey");

CREATE INDEX "PhotoRunImage_image_idx" ON public."PhotoRunImage" USING btree ("imageId");

CREATE UNIQUE INDEX "PhotoRunImage_run_image_work_key" ON public."PhotoRunImage" USING btree ("runId", "imageId", "workKey");

CREATE INDEX "Plant_gardenGuideKey_idx" ON public."Plant" USING btree ("gardenGuideKey");

CREATE INDEX "Plant_ingredientId_idx" ON public."Plant" USING btree ("ingredientId");

CREATE UNIQUE INDEX "Plant_shortcode_unique" ON public."Plant" USING btree (shortcode);

CREATE INDEX "Planting_locationId_idx" ON public."Planting" USING btree ("locationId");

CREATE INDEX "Planting_plantId_idx" ON public."Planting" USING btree ("plantId");

CREATE UNIQUE INDEX "Planting_shortcode_unique" ON public."Planting" USING btree (shortcode);

CREATE INDEX "Planting_sourceProductId_idx" ON public."Planting" USING btree ("sourceProductId");

CREATE INDEX "Planting_status_idx" ON public."Planting" USING btree (status);

CREATE INDEX "Planting_taskId_idx" ON public."Planting" USING btree ("taskId");

CREATE INDEX "ProductCategory_feature_idx" ON public."ProductCategory" USING btree (feature);

CREATE UNIQUE INDEX "ProductCategory_feature_live_unique" ON public."ProductCategory" USING btree (feature) WHERE (("deletedAt" IS NULL) AND (feature IS NOT NULL));

CREATE INDEX "ProductCategory_parentId_idx" ON public."ProductCategory" USING btree ("parentId");

CREATE UNIQUE INDEX "ProductCategory_parent_name_key" ON public."ProductCategory" USING btree ("parentId", name) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "ProductCategory_shortcode_unique" ON public."ProductCategory" USING btree (shortcode);

CREATE INDEX "ProductCategory_spendingCategoryId_idx" ON public."ProductCategory" USING btree ("spendingCategoryId");

CREATE INDEX "ProductConversionCoverage_island_idx" ON public."ProductConversionCoverage" USING btree ("islandCount");

CREATE INDEX "ProductConversionCoverage_status_idx" ON public."ProductConversionCoverage" USING btree (status);

CREATE INDEX "ProductConversionCoverage_tier_idx" ON public."ProductConversionCoverage" USING btree ("coverageTier");

CREATE INDEX "ProductUnitMapping_productId_idx" ON public."ProductUnitMapping" USING btree ("productId");

CREATE INDEX "Product_brandId_idx" ON public."Product" USING btree ("brandId");

CREATE INDEX "Product_categoryId_idx" ON public."Product" USING btree ("categoryId");

CREATE INDEX "Product_createdAt_idx" ON public."Product" USING btree ("createdAt");

CREATE INDEX "Product_growsPlantId_idx" ON public."Product" USING btree ("growsPlantId");

CREATE INDEX "Product_ingredientId_idx" ON public."Product" USING btree ("ingredientId");

CREATE INDEX "Product_name_brandId_idx" ON public."Product" USING btree (name, "brandId");

CREATE UNIQUE INDEX "Product_name_brandId_key" ON public."Product" USING btree (name, "brandId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "Product_name_gin_idx" ON public."Product" USING gin (name public.gin_trgm_ops) WITH (fastupdate=off);

CREATE UNIQUE INDEX "Product_shortcode_unique" ON public."Product" USING btree (shortcode);

CREATE INDEX "Project_assigneeId_idx" ON public."Project" USING btree ("assigneeId");

CREATE INDEX "Project_kind_idx" ON public."Project" USING btree (kind);

CREATE INDEX "Project_name_active_idx" ON public."Project" USING btree (name) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Project_name_gin_idx" ON public."Project" USING gin (name public.gin_trgm_ops) WITH (fastupdate=off);

CREATE INDEX "Project_parentProjectId_idx" ON public."Project" USING btree ("parentProjectId");

CREATE UNIQUE INDEX "Project_shortcode_unique" ON public."Project" USING btree (shortcode);

CREATE INDEX "Project_startDate_idx" ON public."Project" USING btree ("startDate");

CREATE INDEX "Project_status_idx" ON public."Project" USING btree (status);

CREATE INDEX "PurchasePaymentEvidence_charged_day_amount_idx" ON public."PurchasePaymentEvidence" USING btree ((("chargedAt")::date), "amountMinor");

CREATE UNIQUE INDEX "PurchasePaymentEvidence_observation_index_key" ON public."PurchasePaymentEvidence" USING btree ("orderObservationId", "evidenceIndex");

CREATE INDEX "PurchasePaymentEvidence_purchase_idx" ON public."PurchasePaymentEvidence" USING btree ("purchaseId");

CREATE UNIQUE INDEX "PurchasePaymentEvidence_source_purchase_index_key" ON public."PurchasePaymentEvidence" USING btree ("sourceClaimId", "purchaseId", "evidenceIndex");

CREATE INDEX "Purchase_date_idx" ON public."Purchase" USING btree (date);

CREATE INDEX "Purchase_defaultProjectId_idx" ON public."Purchase" USING btree ("defaultProjectId");

CREATE INDEX "Purchase_displayLabel_gin_idx" ON public."Purchase" USING gin ("displayLabel" public.gin_trgm_ops) WITH (fastupdate=off);

CREATE INDEX "Purchase_orderId_gin_idx" ON public."Purchase" USING gin ("orderId" public.gin_trgm_ops) WITH (fastupdate=off);

CREATE INDEX "Purchase_purchaserOverrideId_idx" ON public."Purchase" USING btree ("purchaserOverrideId");

CREATE INDEX "Purchase_runId_idx" ON public."Purchase" USING btree ("runId");

CREATE UNIQUE INDEX "Purchase_shortcode_unique" ON public."Purchase" USING btree (shortcode);

CREATE INDEX "Purchase_spendingCategoryId_idx" ON public."Purchase" USING btree ("spendingCategoryId");

CREATE INDEX "Purchase_vendorAccountId_idx" ON public."Purchase" USING btree ("vendorAccountId");

CREATE INDEX "Purchase_vendorId_idx" ON public."Purchase" USING btree ("vendorId");

CREATE INDEX "Purchase_vendor_order_hash_idx" ON public."Purchase" USING btree (md5(upper((regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace("orderId", '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*'::text, ''::text, 'i'::text), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*'::text, ''::text, 'i'::text), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$'::text, ''::text, 'g'::text), '^#+'::text, ''::text), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$'::text, ''::text, 'g'::text) COLLATE "und-x-icu")))) WHERE (("orderId" IS NOT NULL) AND ("deletedAt" IS NULL));

CREATE INDEX "RecipeSectionIngredient_ingredientId_idx" ON public."RecipeSectionIngredient" USING btree ("ingredientId");

CREATE INDEX "RecipeSectionIngredient_recipeSectionId_idx" ON public."RecipeSectionIngredient" USING btree ("recipeSectionId");

CREATE INDEX "RecipeSection_createdAt_idx" ON public."RecipeSection" USING btree ("createdAt");

CREATE INDEX "RecipeSection_recipeId_idx" ON public."RecipeSection" USING btree ("recipeId");

CREATE INDEX "Recipe_cookbookId_idx" ON public."Recipe" USING btree ("cookbookId");

CREATE UNIQUE INDEX "Recipe_cookbookId_name_key" ON public."Recipe" USING btree ("cookbookId", name) WHERE (("cookbookId" IS NOT NULL) AND ("deletedAt" IS NULL));

CREATE INDEX "Recipe_created_at_desc_idx" ON public."Recipe" USING btree ("createdAt" DESC NULLS LAST);

CREATE INDEX "Recipe_forkedFromRecipeId_idx" ON public."Recipe" USING btree ("forkedFromRecipeId");

CREATE INDEX "Recipe_name_active_idx" ON public."Recipe" USING btree (name) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Recipe_name_key" ON public."Recipe" USING btree (name) WHERE (("deletedAt" IS NULL) AND ("sourceType" IS DISTINCT FROM 'Book'::text));

CREATE UNIQUE INDEX "Recipe_shortcode_unique" ON public."Recipe" USING btree (shortcode);

CREATE INDEX "Recipe_sourceType_idx" ON public."Recipe" USING btree ("sourceType");

CREATE INDEX "Recipe_totals_stale_idx" ON public."Recipe" USING btree ("totalsComputedAt") WHERE ("totalsComputedAt" IS NULL);

CREATE INDEX "RecordKey_entity_idx" ON public."RecordKey" USING btree (entity, "entityId");

CREATE INDEX "RunControlEvent_run_created_idx" ON public."RunControlEvent" USING btree ("runId", "createdAt");

CREATE INDEX "RunOperation_claim_email_message_idx" ON public."RunOperation" USING btree (((result #>> '{email,messageId}'::text[]))) WHERE ((kind = 'claim_next_work'::text) AND (state = 'completed'::text));

CREATE INDEX "RunOperation_completed_target_idx" ON public."RunOperation" USING btree ("left"((result #>> '{target,entityId}'::text[]), 64), "left"((result #>> '{target,entityKind}'::text[]), 64), "runId") WHERE ((kind = 'target_outcome'::text) AND (state = 'completed'::text));

CREATE INDEX "RunOperation_mail_attempt_message_idx" ON public."RunOperation" USING btree (md5((result #>> '{source,messageId}'::text[]))) WHERE (kind = 'mail_extraction_attempt'::text);

CREATE INDEX "RunOperation_mail_outcome_email_idx" ON public."RunOperation" USING btree (((result #>> '{target,entityId}'::text[])), "completedAt" DESC NULLS LAST) WHERE ((kind = 'target_outcome'::text) AND ((result -> 'mailOutcome'::text) IS NOT NULL));

CREATE UNIQUE INDEX "RunOperation_mail_outcome_id_key" ON public."RunOperation" USING btree (((result #>> '{mailOutcome,id}'::text[]))) WHERE ((kind = 'target_outcome'::text) AND ((result -> 'mailOutcome'::text) IS NOT NULL));

CREATE UNIQUE INDEX "RunOperation_run_operation_key" ON public."RunOperation" USING btree ("runId", "operationId");

CREATE INDEX "RunOperation_run_state_idx" ON public."RunOperation" USING btree ("runId", state, id);

CREATE INDEX "RunPushRegistration_device_idx" ON public."RunPushRegistration" USING btree ("deviceId");

CREATE UNIQUE INDEX "RunPushRegistration_run_device_kind_key" ON public."RunPushRegistration" USING btree ("runId", "deviceId", kind);

CREATE UNIQUE INDEX "RunStep_run_key" ON public."RunStep" USING btree ("runId", key);

CREATE UNIQUE INDEX "Run_clientKey_unique" ON public."Run" USING btree ("clientKey") WHERE ("clientKey" IS NOT NULL);

CREATE UNIQUE INDEX "Run_dispatch_event_unique" ON public."Run" USING btree ("dispatchEventId") WHERE ("dispatchEventId" IS NOT NULL);

CREATE INDEX "Run_ended_summary_idx" ON public."Run" USING btree ("endedAt" DESC NULLS LAST) WHERE (("endedAt" IS NOT NULL) AND (trigger <> 'ephemeral'::text) AND (purpose <> ALL (ARRAY['ai_suggest'::text, 'background'::text])));

CREATE INDEX "Run_live_id_idx" ON public."Run" USING btree (id) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Run_live_routine_purpose_trigger_idx" ON public."Run" USING btree (routine, purpose, trigger) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Run_live_routine_startedAt_idx" ON public."Run" USING btree (routine, "startedAt" DESC NULLS LAST, shortcode, id) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Run_live_status_failure_purpose_idx" ON public."Run" USING btree (status, "failureCode", purpose) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Run_mail_discovery_completed_endedAt_idx" ON public."Run" USING btree ("ledgerPartyId", "endedAt" DESC NULLS LAST) WHERE (("deletedAt" IS NULL) AND (purpose = 'mail_discovery'::text) AND (status = 'completed'::text) AND ("endedAt" IS NOT NULL));

CREATE UNIQUE INDEX "Run_one_active_mail_discovery" ON public."Run" USING btree ("ledgerPartyId", COALESCE((input ->> 'mailboxId'::text), ''::text), md5(COALESCE(
CASE
    WHEN (((progress -> 'discoveryScope'::text) ->> 'kind'::text) = 'query'::text) THEN ((progress -> 'discoveryScope'::text) ->> 'key'::text)
    ELSE NULL::text
END, ''::text))) WHERE ((purpose = 'mail_discovery'::text) AND (status = 'running'::text));

CREATE UNIQUE INDEX "Run_one_active_maintenance" ON public."Run" USING btree (purpose) WHERE ((purpose = 'maintenance'::text) AND (status = ANY (ARRAY['running'::text, 'paused_auth'::text])));

CREATE UNIQUE INDEX "Run_one_active_vendor_account_key" ON public."Run" USING btree ("vendorAccountId") WHERE (("vendorAccountId" IS NOT NULL) AND (status = ANY (ARRAY['running'::text, 'paused'::text, 'paused_auth'::text, 'paused_offline'::text])));

CREATE INDEX "Run_parent_started_idx" ON public."Run" USING btree ("parentRunId", "startedAt");

CREATE INDEX "Run_party_evidenceRevision_idx" ON public."Run" USING btree ("ledgerPartyId", ((input ->> 'evidenceRevision'::text))) WHERE ((input ->> 'evidenceRevision'::text) IS NOT NULL);

CREATE INDEX "Run_party_started_idx" ON public."Run" USING btree ("ledgerPartyId", "startedAt" DESC NULLS LAST);

CREATE INDEX "Run_predecessorRunId_idx" ON public."Run" USING btree ("predecessorRunId");

CREATE UNIQUE INDEX "Run_shortcode_unique" ON public."Run" USING btree (shortcode);

CREATE INDEX "Run_vendorAccount_started_idx" ON public."Run" USING btree ("vendorAccountId", "startedAt" DESC NULLS LAST);

CREATE INDEX "ScopeDep_key_idx" ON public."ScopeDep" USING btree (key);

CREATE INDEX "ScopeDirty_claim_idx" ON public."ScopeDirty" USING btree (lane, "scopeKind", "availableAt", seq);

CREATE INDEX "ScopeDirty_held_idx" ON public."ScopeDirty" USING btree ("claimDeadline") WHERE ("claimToken" IS NOT NULL);

CREATE INDEX "ScopeState_gaps_idx" ON public."ScopeState" USING gin (gaps jsonb_path_ops) WITH (fastupdate='false');

CREATE INDEX "ScopeState_reconciledAt_idx" ON public."ScopeState" USING btree ("reconciledAt" DESC NULLS LAST) WHERE ("reconciledAt" IS NOT NULL);

CREATE INDEX "ScopeState_stage_idx" ON public."ScopeState" USING btree (stage, "nextActor");

CREATE INDEX "ScopeState_work_open_idx" ON public."ScopeState" USING btree ("scopeKind", "scopeKey") WHERE (("mergedIntoKey" IS NULL) AND (gaps <> '[]'::jsonb));

CREATE UNIQUE INDEX "SearchDocument_live_entity_key" ON public."SearchDocument" USING btree ("entityKind", "entityId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "SearchDocument_name_prefix_gin_idx" ON public."SearchDocument" USING gin (public.search_name_prefixes((aliases || keywords))) WHERE ("deletedAt" IS NULL);

CREATE INDEX "SearchDocument_name_prefix_overflow_idx" ON public."SearchDocument" USING btree (id) WHERE (("deletedAt" IS NULL) AND (public.search_name_prefixes((aliases || keywords)) IS NULL));

CREATE INDEX "SearchDocument_normalized_gist_idx" ON public."SearchDocument" USING gist ("normalizedText" public.gist_trgm_ops) WHERE ("deletedAt" IS NULL);

CREATE INDEX "SearchDocument_title_active_idx" ON public."SearchDocument" USING btree (lower(title) text_pattern_ops) WHERE ("deletedAt" IS NULL);

CREATE INDEX "SearchDocument_vector_gin_idx" ON public."SearchDocument" USING gin ("searchVector") WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "ShipmentObservationCapture_observation_capture_key" ON public."ShipmentObservationCapture" USING btree ("observationId", "captureId");

CREATE INDEX "ShipmentObservation_shipment_idx" ON public."ShipmentObservation" USING btree ("shipmentId");

CREATE INDEX "ShipmentObservation_source_fingerprint_idx" ON public."ShipmentObservation" USING btree ("shipmentId", "sourceKey", fingerprint);

CREATE INDEX "ShipmentPackageObservation_scope_idx" ON public."ShipmentPackageObservation" USING btree ("scopeKey", "createdAt");

CREATE UNIQUE INDEX "ShipmentSourceCapture_source_checksum_key" ON public."ShipmentSourceCapture" USING btree ("sourceKey", checksum);

CREATE INDEX "ShipmentSourceCapture_text_gin_idx" ON public."ShipmentSourceCapture" USING gin (upper(regexp_replace(((((((COALESCE(("originalContent" ->> 'bodyText'::text), ''::text) || ' '::text) || COALESCE(("originalContent" ->> 'bodyHtml'::text), ''::text)) || ' '::text) || COALESCE((source ->> 'content'::text), ''::text)) || ' '::text) || COALESCE((source ->> 'url'::text), ''::text)), '[[:space:]]'::text, ''::text, 'g'::text)) public.gin_trgm_ops) WITH (fastupdate=off);

CREATE INDEX "ShipmentSourcePackage_shipment_idx" ON public."ShipmentSourcePackage" USING btree ("shipmentId");

CREATE UNIQUE INDEX "ShipmentSourcePackage_source_package_key" ON public."ShipmentSourcePackage" USING btree ("sourceKey", "packageKey");

CREATE INDEX "Shipment_carrierId_trackingNumber_idx" ON public."Shipment" USING btree ("carrierId", "trackingNumber");

CREATE INDEX "Shipment_purchaseId_idx" ON public."Shipment" USING btree ("purchaseId");

CREATE UNIQUE INDEX "Shipment_shortcode_unique" ON public."Shipment" USING btree (shortcode);

CREATE INDEX "SourceObservationAnnotation_account_idx" ON public."SourceObservationAnnotation" USING btree ("accountId");

CREATE INDEX "SourceObservationAnnotation_superseded_idx" ON public."SourceObservationAnnotation" USING btree ("supersededByObservationId");

CREATE INDEX "SourceObservationAnnotation_withdrawal_idx" ON public."SourceObservationAnnotation" USING btree ("withdrawalImportId");

CREATE INDEX "SourceOccurrence_acceptedTransactionId_idx" ON public."SourceOccurrence" USING btree ("acceptedTransactionId");

CREATE INDEX "SourceOccurrence_account_review_idx" ON public."SourceOccurrence" USING btree ("accountId", "reviewState", "lastObservedAt");

CREATE INDEX "SourceOccurrence_currentObservationId_idx" ON public."SourceOccurrence" USING btree ("currentObservationId");

CREATE INDEX "SourceOccurrence_physicalImportId_idx" ON public."SourceOccurrence" USING btree ("physicalImportId");

CREATE UNIQUE INDEX "SourceOccurrence_position_key" ON public."SourceOccurrence" USING btree ("physicalImportId", "physicalPosition") WHERE ("identityKind" = 'positioned'::text);

CREATE UNIQUE INDEX "SourceOccurrence_provider_key" ON public."SourceOccurrence" USING btree (source, "identityScope", "providerIdentity") WHERE ("identityKind" = 'provider'::text);

CREATE INDEX "SourceOccurrence_replacementObservationId_idx" ON public."SourceOccurrence" USING btree ("replacementObservationId");

CREATE UNIQUE INDEX "SourceOccurrence_shortcode_unique" ON public."SourceOccurrence" USING btree (shortcode);

CREATE INDEX "SourceOccurrence_source_review_idx" ON public."SourceOccurrence" USING btree (source, "reviewState");

CREATE INDEX "SourceOccurrence_supersededByOccurrenceId_idx" ON public."SourceOccurrence" USING btree ("supersededByOccurrenceId");

CREATE INDEX "SourceOccurrence_withdrawalImportId_idx" ON public."SourceOccurrence" USING btree ("withdrawalImportId");

CREATE UNIQUE INDEX "SourceOrderObservation_content_key" ON public."SourceOrderObservation" USING btree ("sourceClaimId", "orderKey", checksum, "contentFingerprint", "purchaseId");

CREATE INDEX "SourceOrderObservation_email_idx" ON public."SourceOrderObservation" USING btree ("emailId");

CREATE INDEX "SourceOrderObservation_order_key_idx" ON public."SourceOrderObservation" USING btree ("orderKey");

CREATE INDEX "SourceOrderObservation_purchase_idx" ON public."SourceOrderObservation" USING btree ("purchaseId");

CREATE INDEX "SourceOrderObservation_run_idx" ON public."SourceOrderObservation" USING btree ("runId");

CREATE UNIQUE INDEX "SourceOrderObservation_source_content_key" ON public."SourceOrderObservation" USING btree ("ledgerPartyId", "sourceKind", "sourceExternalKey", "orderKey", checksum, "contentFingerprint") WHERE ("purchaseId" IS NULL);

CREATE INDEX "SourceTransactionRecord_amount_date_idx" ON public."SourceTransactionRecord" USING btree ("providerAmountMinor", "statementDate");

CREATE INDEX "SourceTransactionRecord_batchId_idx" ON public."SourceTransactionRecord" USING btree ("batchId");

CREATE UNIQUE INDEX "SourceTransactionRecord_batch_position_key" ON public."SourceTransactionRecord" USING btree ("batchId", "rowPosition") WHERE ("deletedAt" IS NULL);

CREATE INDEX "SourceTransactionRecord_descriptor_date_amount_idx" ON public."SourceTransactionRecord" USING btree (source, "accountDescriptor", "statementDate", "providerAmountMinor");

CREATE INDEX "SourceTransactionRecord_occurrence_facts_idx" ON public."SourceTransactionRecord" USING btree ("occurrenceId", "factFingerprint");

CREATE INDEX "SourceTransactionRecord_rawDescription_gin_idx" ON public."SourceTransactionRecord" USING gin ("rawDescription" public.gin_trgm_ops) WITH (fastupdate=off);

CREATE UNIQUE INDEX "SourceTransactionRecord_shortcode_unique" ON public."SourceTransactionRecord" USING btree (shortcode);

CREATE INDEX "SourceTransactionRecord_source_providerTransactionId_idx" ON public."SourceTransactionRecord" USING btree (source, "providerTransactionId");

CREATE INDEX "SourceTransactionRecord_statementDate_idx" ON public."SourceTransactionRecord" USING btree ("statementDate");

CREATE INDEX "SpendingCategory_parentId_idx" ON public."SpendingCategory" USING btree ("parentId");

CREATE UNIQUE INDEX "SpendingCategory_shortcode_unique" ON public."SpendingCategory" USING btree (shortcode);

CREATE INDEX "Suggestion_active_suppression_idx" ON public."Suggestion" USING btree (entity, "recordId") WHERE (active AND (suppression IS NOT NULL));

CREATE INDEX "Suggestion_active_value_status_idx" ON public."Suggestion" USING btree (status, md5(("suggestedValue" #>> '{}'::text[]))) WHERE active;

CREATE INDEX "Suggestion_connection_source_ref_idx" ON public."Suggestion" USING btree (((evidence #>> '{candidate,source,entityKind}'::text[])), ((evidence #>> '{candidate,source,entityId}'::text[]))) INCLUDE (id) WHERE ((subject ->> 'scope'::text) ~~ 'connection.%'::text);

CREATE INDEX "Suggestion_connection_target_ref_idx" ON public."Suggestion" USING btree (((evidence #>> '{candidate,target,entityKind}'::text[])), ((evidence #>> '{candidate,target,entityId}'::text[]))) INCLUDE (id) WHERE ((subject ->> 'scope'::text) ~~ 'connection.%'::text);

CREATE INDEX "Suggestion_entity_field_status_idx" ON public."Suggestion" USING btree (entity, field, status);

CREATE INDEX "Suggestion_entity_record_status_idx" ON public."Suggestion" USING btree (entity, "recordId", status);

CREATE INDEX "Suggestion_evaluation_idx" ON public."Suggestion" USING btree ("evaluationId");

CREATE INDEX "Suggestion_family_active_idx" ON public."Suggestion" USING btree (family, active, status);

CREATE INDEX "Suggestion_ledger_party_idx" ON public."Suggestion" USING btree ("ledgerPartyId", family, status);

CREATE INDEX "Suggestion_member_decision_idx" ON public."Suggestion" USING btree (entity, "recordId") WHERE ((status = 'superseded'::text) AND (decisions <> '[]'::jsonb));

CREATE UNIQUE INDEX "Suggestion_publication_key" ON public."Suggestion" USING btree ("publicationKey");

CREATE INDEX "Suggestion_reference_records_idx" ON public."Suggestion" USING gin (((evidence -> 'records'::text)));

CREATE INDEX "Suggestion_run_status_idx" ON public."Suggestion" USING btree ("runId", status);

CREATE INDEX "Suggestion_served_other_id_idx" ON public."Suggestion" USING btree (md5((subject ->> 'otherId'::text))) WHERE ((subject ->> 'otherId'::text) IS NOT NULL);

CREATE INDEX "Suggestion_served_source_ref_idx" ON public."Suggestion" USING btree (md5((judgment #>> '{create,sourceRef,source}'::text[])), md5((judgment #>> '{create,sourceRef,externalId}'::text[]))) WHERE (((judgment #>> '{create,sourceRef,source}'::text[]) IS NOT NULL) AND ((judgment #>> '{create,sourceRef,externalId}'::text[]) IS NOT NULL));

CREATE INDEX "Task_assigneeId_idx" ON public."Task" USING btree ("assigneeId");

CREATE INDEX "Task_dueDate_idx" ON public."Task" USING btree ("dueDate");

CREATE INDEX "Task_parentTaskId_idx" ON public."Task" USING btree ("parentTaskId");

CREATE INDEX "Task_projectId_idx" ON public."Task" USING btree ("projectId");

CREATE UNIQUE INDEX "Task_shortcode_unique" ON public."Task" USING btree (shortcode);

CREATE INDEX "Task_status_idx" ON public."Task" USING btree (status);

CREATE INDEX "Task_subjectProductId_idx" ON public."Task" USING btree ("subjectProductId");

CREATE UNIQUE INDEX "TransactionImportRecord_import_row_key" ON public."TransactionImportRecord" USING btree ("importId", "statementRowId");

CREATE UNIQUE INDEX "TransactionImportRecord_position_key" ON public."TransactionImportRecord" USING btree ("importId", "rowPosition") WHERE ("rowPosition" IS NOT NULL);

CREATE INDEX "TransactionImportRecord_row_idx" ON public."TransactionImportRecord" USING btree ("statementRowId");

CREATE UNIQUE INDEX "TransactionImport_shortcode_unique" ON public."TransactionImport" USING btree (shortcode);

CREATE UNIQUE INDEX "TransactionImport_source_fingerprint_key" ON public."TransactionImport" USING btree (source, fingerprint) WHERE ("deletedAt" IS NULL);

CREATE INDEX "TransactionImport_source_idx" ON public."TransactionImport" USING btree (source);

CREATE INDEX "UpcLookupCache_status_idx" ON public."UpcLookupCache" USING btree (status);

CREATE INDEX "VendorAccount_ledgerPartyId_idx" ON public."VendorAccount" USING btree ("ledgerPartyId");

CREATE UNIQUE INDEX "VendorAccount_shortcode_unique" ON public."VendorAccount" USING btree (shortcode);

CREATE INDEX "VendorAccount_vendorId_idx" ON public."VendorAccount" USING btree ("vendorId");

CREATE UNIQUE INDEX "VendorAccount_vendor_member_key" ON public."VendorAccount" USING btree ("vendorId", "ledgerPartyId") WHERE ("deletedAt" IS NULL);

CREATE INDEX "Vendor_defaultSpendingCategoryId_idx" ON public."Vendor" USING btree ("defaultSpendingCategoryId");

CREATE INDEX "Vendor_lower_name_live_idx" ON public."Vendor" USING btree (lower(name)) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Vendor_name_idx" ON public."Vendor" USING btree (name) WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Vendor_name_live_key" ON public."Vendor" USING btree (lower(btrim(name))) WHERE ("deletedAt" IS NULL);

CREATE INDEX "Vendor_orderEmailSenderPolicies_gin_idx" ON public."Vendor" USING gin ("orderEmailSenderPolicies") WHERE ("deletedAt" IS NULL);

CREATE INDEX "Vendor_orderEmailSenders_gin_idx" ON public."Vendor" USING gin ("orderEmailSenders") WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX "Vendor_shortcode_unique" ON public."Vendor" USING btree (shortcode);

CREATE UNIQUE INDEX "Vendor_systemKey_key" ON public."Vendor" USING btree ("systemKey");

CREATE INDEX oauth_access_token_authorization_code_id_idx ON public.oauth_access_token USING btree (authorization_code_id);

CREATE INDEX oauth_access_token_client_id_idx ON public.oauth_access_token USING btree (client_id);

CREATE INDEX oauth_access_token_refresh_id_idx ON public.oauth_access_token USING btree (refresh_id);

CREATE INDEX oauth_access_token_session_id_idx ON public.oauth_access_token USING btree (session_id);

CREATE INDEX oauth_access_token_user_id_idx ON public.oauth_access_token USING btree (user_id);

CREATE INDEX oauth_client_resource_client_id_idx ON public.oauth_client_resource USING btree (client_id);

CREATE UNIQUE INDEX oauth_client_resource_client_id_resource_id_unique ON public.oauth_client_resource USING btree (client_id, resource_id);

CREATE INDEX oauth_client_resource_resource_id_idx ON public.oauth_client_resource USING btree (resource_id);

CREATE INDEX oauth_client_user_id_idx ON public.oauth_client USING btree (user_id);

CREATE INDEX oauth_consent_client_id_idx ON public.oauth_consent USING btree (client_id);

CREATE INDEX oauth_consent_user_id_idx ON public.oauth_consent USING btree (user_id);

CREATE INDEX oauth_refresh_token_authorization_code_id_idx ON public.oauth_refresh_token USING btree (authorization_code_id);

CREATE INDEX oauth_refresh_token_client_id_idx ON public.oauth_refresh_token USING btree (client_id);

CREATE INDEX oauth_refresh_token_session_id_idx ON public.oauth_refresh_token USING btree (session_id);

CREATE INDEX oauth_refresh_token_user_id_idx ON public.oauth_refresh_token USING btree (user_id);

CREATE INDEX passkey_credential_id_idx ON public.passkey USING btree (credential_id);

CREATE INDEX passkey_user_id_idx ON public.passkey USING btree (user_id);

CREATE TRIGGER "ExternalSource_reject_generic_issuer" BEFORE INSERT OR UPDATE OF "vendorId" ON public."ExternalSource" FOR EACH ROW EXECUTE FUNCTION public.cubby_guard_generic_brand();

CREATE TRIGGER "FactKey_retired_order_scope" BEFORE INSERT OR UPDATE ON public."FactKey" FOR EACH ROW EXECUTE FUNCTION public.cubby_fence_retired_order_scope();

CREATE TRIGGER "Purchase_reject_generic_seller" BEFORE INSERT OR UPDATE OF "vendorId" ON public."Purchase" FOR EACH ROW EXECUTE FUNCTION public.cubby_guard_generic_brand();

CREATE CONSTRAINT TRIGGER "Purchase_vendor_order_identity" AFTER INSERT OR UPDATE ON public."Purchase" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.cubby_guard_purchase_order_identity();

CREATE TRIGGER "Run_guard_mail_discovery_admission" BEFORE INSERT OR UPDATE OF purpose, "ledgerPartyId", input ON public."Run" FOR EACH ROW WHEN ((new.purpose = 'mail_discovery'::text)) EXECUTE FUNCTION public.cubby_guard_mail_discovery_admission();

CREATE TRIGGER "Run_guard_mail_discovery_state" BEFORE UPDATE OF status, progress, "failureCode" ON public."Run" FOR EACH ROW WHEN (((new.purpose = 'mail_discovery'::text) AND ((old.status IS DISTINCT FROM new.status) OR (old."failureCode" IS DISTINCT FROM new."failureCode") OR ((old.progress -> 'discoveryScope'::text) IS DISTINCT FROM (new.progress -> 'discoveryScope'::text)) OR ((old.progress ->> 'attempt'::text) IS DISTINCT FROM (new.progress ->> 'attempt'::text)) OR ((old.progress ->> 'admissionRequestedAt'::text) IS DISTINCT FROM (new.progress ->> 'admissionRequestedAt'::text))))) EXECUTE FUNCTION public.cubby_guard_mail_discovery_admission();

CREATE TRIGGER "ScopeDirty_retired_order_scope" BEFORE INSERT OR UPDATE ON public."ScopeDirty" FOR EACH ROW EXECUTE FUNCTION public.cubby_fence_retired_order_scope();

CREATE TRIGGER "ShipmentObservation_identity_lock" BEFORE INSERT OR DELETE OR UPDATE ON public."ShipmentObservation" FOR EACH ROW EXECUTE FUNCTION public.shipment_identity_lock();

CREATE CONSTRAINT TRIGGER "ShipmentObservation_tracking_period_unique" AFTER INSERT OR DELETE OR UPDATE ON public."ShipmentObservation" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.shipment_identity_check();

CREATE TRIGGER "Shipment_identity_lock" BEFORE INSERT OR DELETE OR UPDATE ON public."Shipment" FOR EACH ROW EXECUTE FUNCTION public.shipment_identity_lock();

CREATE CONSTRAINT TRIGGER "Shipment_tracking_period_unique" AFTER INSERT OR UPDATE ON public."Shipment" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.shipment_identity_check();

CREATE TRIGGER "VendorAccount_reject_generic_seller" BEFORE INSERT OR UPDATE OF "vendorId" ON public."VendorAccount" FOR EACH ROW EXECUTE FUNCTION public.cubby_guard_generic_brand();

CREATE TRIGGER "Vendor_protect_generic_brand" BEFORE DELETE OR UPDATE ON public."Vendor" FOR EACH ROW EXECUTE FUNCTION public.cubby_guard_generic_brand();

ALTER TABLE ONLY public."AiAnalysis"
    ADD CONSTRAINT "AiAnalysis_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."AiUsage"
    ADD CONSTRAINT "AiUsage_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."AiUsage"
    ADD CONSTRAINT "AiUsage_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."AskScope"
    ADD CONSTRAINT "AskScope_askId_Ask_id_fk" FOREIGN KEY ("askId") REFERENCES public."Ask"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES public."Device"(id) ON DELETE SET NULL;

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id) ON DELETE SET NULL;

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES public."user"(id);

ALTER TABLE ONLY public."Cookbook"
    ADD CONSTRAINT "Cookbook_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Cookbook"
    ADD CONSTRAINT "Cookbook_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."DataException"
    ADD CONSTRAINT "DataException_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."DeviceAlertDelivery"
    ADD CONSTRAINT "DeviceAlertDelivery_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES public."Device"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."EmailCandidateObservation"
    ADD CONSTRAINT "EmailCandidateObservation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."EmailCandidateObservation"
    ADD CONSTRAINT "EmailCandidateObservation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."EmailClassificationObservation"
    ADD CONSTRAINT "EmailClassificationObservation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."EmailClassificationObservation"
    ADD CONSTRAINT "EmailClassificationObservation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."EmailClassificationObservation"
    ADD CONSTRAINT "EmailClassificationObservation_usageId_AiUsage_id_fk" FOREIGN KEY ("usageId") REFERENCES public."AiUsage"(id);

ALTER TABLE ONLY public."EmailFinancialAssociation"
    ADD CONSTRAINT "EmailFinancialAssociation_decidedByUserId_user_id_fk" FOREIGN KEY ("decidedByUserId") REFERENCES public."user"(id);

ALTER TABLE ONLY public."EmailFinancialAssociation"
    ADD CONSTRAINT "EmailFinancialAssociation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."EmailFinancialAssociation"
    ADD CONSTRAINT "EmailFinancialAssociation_reviewedAccountId_FinancialAccount_id" FOREIGN KEY ("reviewedAccountId") REFERENCES public."FinancialAccount"(id);

ALTER TABLE ONLY public."EmailFinancialAssociation"
    ADD CONSTRAINT "EmailFinancialAssociation_transactionId_FinancialTransaction_id" FOREIGN KEY ("transactionId") REFERENCES public."FinancialTransaction"(id);

ALTER TABLE ONLY public."EmailReadSnapshot"
    ADD CONSTRAINT "EmailReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."EmailRetrievalFailure"
    ADD CONSTRAINT "EmailRetrievalFailure_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."EmailRetrievalFailure"
    ADD CONSTRAINT "EmailRetrievalFailure_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."Email"
    ADD CONSTRAINT "Email_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Email"
    ADD CONSTRAINT "Email_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Email"
    ADD CONSTRAINT "Email_orderMailId_OrderMail_id_fk" FOREIGN KEY ("orderMailId") REFERENCES public."OrderMail"(id);

ALTER TABLE ONLY public."Email"
    ADD CONSTRAINT "Email_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."EntityAttachment"
    ADD CONSTRAINT "EntityAttachment_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."EntityAttachment"
    ADD CONSTRAINT "EntityAttachment_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."EntityEmbedding"
    ADD CONSTRAINT "EntityEmbedding_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."EntityExternalId"
    ADD CONSTRAINT "EntityExternalId_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."EntityExternalId"
    ADD CONSTRAINT "EntityExternalId_source_ExternalSource_slug_fk" FOREIGN KEY (source) REFERENCES public."ExternalSource"(slug) ON UPDATE CASCADE;

ALTER TABLE ONLY public."EntityLink"
    ADD CONSTRAINT "EntityLink_from_fk" FOREIGN KEY ("fromEntityId", "fromKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."EntityLink"
    ADD CONSTRAINT "EntityLink_to_fk" FOREIGN KEY ("toEntityId", "toKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."Entity"
    ADD CONSTRAINT "Entity_mergedIntoId_Entity_id_fk" FOREIGN KEY ("mergedIntoId") REFERENCES public."Entity"(id);

ALTER TABLE ONLY public."ExpenseAttribution"
    ADD CONSTRAINT "ExpenseAttribution_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES public."Expense"(id);

ALTER TABLE ONLY public."ExpenseAttribution"
    ADD CONSTRAINT "ExpenseAttribution_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."ExpenseReadSnapshot"
    ADD CONSTRAINT "ExpenseReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."Expense"
    ADD CONSTRAINT "Expense_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Expense"
    ADD CONSTRAINT "Expense_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."Expense"
    ADD CONSTRAINT "Expense_projectId_Project_id_fk" FOREIGN KEY ("projectId") REFERENCES public."Project"(id);

ALTER TABLE ONLY public."Expense"
    ADD CONSTRAINT "Expense_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."Expense"
    ADD CONSTRAINT "Expense_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES public."SpendingCategory"(id);

ALTER TABLE ONLY public."ExternalSource"
    ADD CONSTRAINT "ExternalSource_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."FinancialAccount"
    ADD CONSTRAINT "FinancialAccount_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."FinancialAccount"
    ADD CONSTRAINT "FinancialAccount_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."FinancialAccount"
    ADD CONSTRAINT "FinancialAccount_primaryCardholderId_LedgerParty_id_fk" FOREIGN KEY ("primaryCardholderId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."FinancialAccount"
    ADD CONSTRAINT "FinancialAccount_providerVendorId_Vendor_id_fk" FOREIGN KEY ("providerVendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."FinancialEvidenceAlias"
    ADD CONSTRAINT "FinancialEvidenceAlias_historicalTransactionId_FinancialTransac" FOREIGN KEY ("historicalTransactionId") REFERENCES public."FinancialTransaction"(id);

ALTER TABLE ONLY public."FinancialEvidenceAlias"
    ADD CONSTRAINT "FinancialEvidenceAlias_observationId_SourceTransactionRecord_id" FOREIGN KEY ("observationId") REFERENCES public."SourceTransactionRecord"(id);

ALTER TABLE ONLY public."FinancialEvidenceAlias"
    ADD CONSTRAINT "FinancialEvidenceAlias_occurrenceId_SourceOccurrence_id_fk" FOREIGN KEY ("occurrenceId") REFERENCES public."SourceOccurrence"(id);

ALTER TABLE ONLY public."FinancialEvidenceAlias"
    ADD CONSTRAINT "FinancialEvidenceAlias_source_ExternalSource_slug_fk" FOREIGN KEY (source) REFERENCES public."ExternalSource"(slug) ON UPDATE CASCADE;

ALTER TABLE ONLY public."FinancialTransactionAllocation"
    ADD CONSTRAINT "FinancialTransactionAllocation_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."FinancialTransactionAllocation"
    ADD CONSTRAINT "FinancialTransactionAllocation_transactionId_FinancialTransacti" FOREIGN KEY ("transactionId") REFERENCES public."FinancialTransaction"(id);

ALTER TABLE ONLY public."FinancialTransaction"
    ADD CONSTRAINT "FinancialTransaction_accountId_FinancialAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES public."FinancialAccount"(id);

ALTER TABLE ONLY public."FinancialTransaction"
    ADD CONSTRAINT "FinancialTransaction_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."FinancialTransaction"
    ADD CONSTRAINT "FinancialTransaction_ledgerTransferId_LedgerTransfer_id_fk" FOREIGN KEY ("ledgerTransferId") REFERENCES public."LedgerTransfer"(id);

ALTER TABLE ONLY public."FinancialTransaction"
    ADD CONSTRAINT "FinancialTransaction_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES public."SpendingCategory"(id);

ALTER TABLE ONLY public."GardenEntry"
    ADD CONSTRAINT "GardenEntry_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."GardenEntry"
    ADD CONSTRAINT "GardenEntry_locationId_Location_id_fk" FOREIGN KEY ("locationId") REFERENCES public."Location"(id);

ALTER TABLE ONLY public."ImageDerivative"
    ADD CONSTRAINT "ImageDerivative_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."ImageEvidence"
    ADD CONSTRAINT "ImageEvidence_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."ImageProcessingEvent"
    ADD CONSTRAINT "ImageProcessingEvent_jobId_ImageProcessingJob_id_fk" FOREIGN KEY ("jobId") REFERENCES public."ImageProcessingJob"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."ImageProcessingJob"
    ADD CONSTRAINT "ImageProcessingJob_derivativeId_ImageDerivative_id_fk" FOREIGN KEY ("derivativeId") REFERENCES public."ImageDerivative"(id);

ALTER TABLE ONLY public."ImageProcessingJob"
    ADD CONSTRAINT "ImageProcessingJob_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."ImageProcessingJob"
    ADD CONSTRAINT "ImageProcessingJob_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."ImageProcessingJob"
    ADD CONSTRAINT "ImageProcessingJob_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."ImageProcessingJob"
    ADD CONSTRAINT "ImageProcessingJob_submissionId_ImageProcessingSubmission_id_fk" FOREIGN KEY ("submissionId") REFERENCES public."ImageProcessingSubmission"(id);

ALTER TABLE ONLY public."ImageProcessingSubmissionJob"
    ADD CONSTRAINT "ImageProcessingSubmissionJob_jobId_ImageProcessingJob_id_fk" FOREIGN KEY ("jobId") REFERENCES public."ImageProcessingJob"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."ImageProcessingSubmissionJob"
    ADD CONSTRAINT "ImageProcessingSubmissionJob_submissionId_ImageProcessingSubmis" FOREIGN KEY ("submissionId") REFERENCES public."ImageProcessingSubmission"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."ImageSighting"
    ADD CONSTRAINT "ImageSighting_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES public."Device"(id);

ALTER TABLE ONLY public."ImageSighting"
    ADD CONSTRAINT "ImageSighting_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES public."Image"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."ImageSighting"
    ADD CONSTRAINT "ImageSighting_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Image"
    ADD CONSTRAINT "Image_capturedByPartyId_LedgerParty_id_fk" FOREIGN KEY ("capturedByPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Image"
    ADD CONSTRAINT "Image_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."ImportPreparedLine"
    ADD CONSTRAINT "ImportPreparedLine_preparedOrderId_ImportPreparedOrder_id_fk" FOREIGN KEY ("preparedOrderId") REFERENCES public."ImportPreparedOrder"(id);

ALTER TABLE ONLY public."ImportPreparedOrder"
    ADD CONSTRAINT "ImportPreparedOrder_primaryDocumentImageId_Image_id_fk" FOREIGN KEY ("primaryDocumentImageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."ImportPreparedOrder"
    ADD CONSTRAINT "ImportPreparedOrder_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."ImportPreparedOrder"
    ADD CONSTRAINT "ImportPreparedOrder_screenshotImageId_Image_id_fk" FOREIGN KEY ("screenshotImageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."ImportPreparedOrder"
    ADD CONSTRAINT "ImportPreparedOrder_targetPurchaseId_Purchase_id_fk" FOREIGN KEY ("targetPurchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."ImportPreparedOrder"
    ADD CONSTRAINT "ImportPreparedOrder_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."ImportSourceClaim"
    ADD CONSTRAINT "ImportSourceClaim_canonicalClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("canonicalClaimId") REFERENCES public."ImportSourceClaim"(id);

ALTER TABLE ONLY public."ImportSourceClaim"
    ADD CONSTRAINT "ImportSourceClaim_firstRunId_Run_id_fk" FOREIGN KEY ("firstRunId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."ImportSourceClaim"
    ADD CONSTRAINT "ImportSourceClaim_lastRunId_Run_id_fk" FOREIGN KEY ("lastRunId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."ImportSourceClaim"
    ADD CONSTRAINT "ImportSourceClaim_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."ImportSourceClaim"
    ADD CONSTRAINT "ImportSourceClaim_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES public."VendorAccount"(id);

ALTER TABLE ONLY public."ImportSourceOrder"
    ADD CONSTRAINT "ImportSourceOrder_acceptedObservationId_SourceOrderObservation_" FOREIGN KEY ("acceptedObservationId") REFERENCES public."SourceOrderObservation"(id);

ALTER TABLE ONLY public."ImportSourceOrder"
    ADD CONSTRAINT "ImportSourceOrder_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."ImportSourceOrder"
    ADD CONSTRAINT "ImportSourceOrder_sourceClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("sourceClaimId") REFERENCES public."ImportSourceClaim"(id);

ALTER TABLE ONLY public."ImportSourceProduct"
    ADD CONSTRAINT "ImportSourceProduct_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES public."Expense"(id);

ALTER TABLE ONLY public."ImportSourceProduct"
    ADD CONSTRAINT "ImportSourceProduct_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."ImportSourceProduct"
    ADD CONSTRAINT "ImportSourceProduct_sourceOrderId_ImportSourceOrder_id_fk" FOREIGN KEY ("sourceOrderId") REFERENCES public."ImportSourceOrder"(id);

ALTER TABLE ONLY public."Ingredient"
    ADD CONSTRAINT "Ingredient_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Ingredient"
    ADD CONSTRAINT "Ingredient_recipeId_Recipe_id_fk" FOREIGN KEY ("recipeId") REFERENCES public."Recipe"(id);

ALTER TABLE ONLY public."InventoryEntry"
    ADD CONSTRAINT "InventoryEntry_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."InventoryEntry"
    ADD CONSTRAINT "InventoryEntry_locationId_Location_id_fk" FOREIGN KEY ("locationId") REFERENCES public."Location"(id);

ALTER TABLE ONLY public."InventoryEntry"
    ADD CONSTRAINT "InventoryEntry_ownerLedgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ownerLedgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."InventoryEntry"
    ADD CONSTRAINT "InventoryEntry_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."InventoryReadSnapshot"
    ADD CONSTRAINT "InventoryReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."LedgerParty"
    ADD CONSTRAINT "LedgerParty_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."LedgerParty"
    ADD CONSTRAINT "LedgerParty_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES public."user"(id);

ALTER TABLE ONLY public."LedgerSourceClaim"
    ADD CONSTRAINT "LedgerSourceClaim_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES public."Expense"(id);

ALTER TABLE ONLY public."LedgerSourceClaim"
    ADD CONSTRAINT "LedgerSourceClaim_ledgerTransferId_LedgerTransfer_id_fk" FOREIGN KEY ("ledgerTransferId") REFERENCES public."LedgerTransfer"(id);

ALTER TABLE ONLY public."LedgerSourceClaim"
    ADD CONSTRAINT "LedgerSourceClaim_source_ExternalSource_slug_fk" FOREIGN KEY (source) REFERENCES public."ExternalSource"(slug) ON UPDATE CASCADE;

ALTER TABLE ONLY public."LedgerTransfer"
    ADD CONSTRAINT "LedgerTransfer_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."LedgerTransfer"
    ADD CONSTRAINT "LedgerTransfer_fromPartyId_LedgerParty_id_fk" FOREIGN KEY ("fromPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."LedgerTransfer"
    ADD CONSTRAINT "LedgerTransfer_toPartyId_LedgerParty_id_fk" FOREIGN KEY ("toPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."LocationReadSnapshot"
    ADD CONSTRAINT "LocationReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."Location"
    ADD CONSTRAINT "Location_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Location"
    ADD CONSTRAINT "Location_parentId_Location_id_fk" FOREIGN KEY ("parentId") REFERENCES public."Location"(id);

ALTER TABLE ONLY public."Location"
    ADD CONSTRAINT "Location_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."MailHandlingReceipt"
    ADD CONSTRAINT "MailHandlingReceipt_emailId_Email_id_fkey" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."MailHandlingReceipt"
    ADD CONSTRAINT "MailHandlingReceipt_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."MailboxCursor"
    ADD CONSTRAINT "MailboxCursor_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."McpToolCall"
    ADD CONSTRAINT "McpToolCall_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id) ON DELETE SET NULL;

ALTER TABLE ONLY public."McpToolCall"
    ADD CONSTRAINT "McpToolCall_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES public."user"(id);

ALTER TABLE ONLY public."MealFoodEntry"
    ADD CONSTRAINT "MealFoodEntry_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES public."Ingredient"(id);

ALTER TABLE ONLY public."MealFoodEntry"
    ADD CONSTRAINT "MealFoodEntry_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."MealFoodEntry"
    ADD CONSTRAINT "MealFoodEntry_mealId_Meal_id_fk" FOREIGN KEY ("mealId") REFERENCES public."Meal"(id);

ALTER TABLE ONLY public."MealFoodEntry"
    ADD CONSTRAINT "MealFoodEntry_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."MealRecipePortion"
    ADD CONSTRAINT "MealRecipePortion_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."MealRecipePortion"
    ADD CONSTRAINT "MealRecipePortion_mealId_Meal_id_fk" FOREIGN KEY ("mealId") REFERENCES public."Meal"(id);

ALTER TABLE ONLY public."MealRecipePortion"
    ADD CONSTRAINT "MealRecipePortion_mealRecipeId_MealRecipe_id_fk" FOREIGN KEY ("mealRecipeId") REFERENCES public."MealRecipe"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."MealRecipe"
    ADD CONSTRAINT "MealRecipe_mealId_Meal_id_fk" FOREIGN KEY ("mealId") REFERENCES public."Meal"(id);

ALTER TABLE ONLY public."MealRecipe"
    ADD CONSTRAINT "MealRecipe_recipeId_Recipe_id_fk" FOREIGN KEY ("recipeId") REFERENCES public."Recipe"(id);

ALTER TABLE ONLY public."Meal"
    ADD CONSTRAINT "Meal_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."OrderMailAttachment"
    ADD CONSTRAINT "OrderMailAttachment_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."OrderMailAttachment"
    ADD CONSTRAINT "OrderMailAttachment_orderMailId_OrderMail_id_fk" FOREIGN KEY ("orderMailId") REFERENCES public."OrderMail"(id);

ALTER TABLE ONLY public."OrderMailEvent"
    ADD CONSTRAINT "OrderMailEvent_orderMailId_OrderMail_id_fk" FOREIGN KEY ("orderMailId") REFERENCES public."OrderMail"(id);

ALTER TABLE ONLY public."OrderMail"
    ADD CONSTRAINT "OrderMail_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."OrderMail"
    ADD CONSTRAINT "OrderMail_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_inventoryLocationId_Location_id_fk" FOREIGN KEY ("inventoryLocationId") REFERENCES public."Location"(id);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_inventoryOwnerPartyId_LedgerParty_id_fk" FOREIGN KEY ("inventoryOwnerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_productCreateBrandId_Vendor_id_fk" FOREIGN KEY ("productCreateBrandId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_productCreateCategoryId_fk" FOREIGN KEY ("productCreateCategoryId") REFERENCES public."ProductCategory"(id);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."PhotoGroupProposal"
    ADD CONSTRAINT "PhotoGroupProposal_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."PhotoInventoryEvidence"
    ADD CONSTRAINT "PhotoInventoryEvidence_locationId_Location_id_fkey" FOREIGN KEY ("locationId") REFERENCES public."Location"(id);

ALTER TABLE ONLY public."PhotoInventoryEvidence"
    ADD CONSTRAINT "PhotoInventoryEvidence_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."PhotoRunImage"
    ADD CONSTRAINT "PhotoRunImage_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."PhotoRunImage"
    ADD CONSTRAINT "PhotoRunImage_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."Plant"
    ADD CONSTRAINT "Plant_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Plant"
    ADD CONSTRAINT "Plant_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES public."Ingredient"(id);

ALTER TABLE ONLY public."Planting"
    ADD CONSTRAINT "Planting_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Planting"
    ADD CONSTRAINT "Planting_locationId_Location_id_fk" FOREIGN KEY ("locationId") REFERENCES public."Location"(id);

ALTER TABLE ONLY public."Planting"
    ADD CONSTRAINT "Planting_plantId_Plant_id_fk" FOREIGN KEY ("plantId") REFERENCES public."Plant"(id);

ALTER TABLE ONLY public."Planting"
    ADD CONSTRAINT "Planting_sourceProductId_Product_id_fk" FOREIGN KEY ("sourceProductId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."Planting"
    ADD CONSTRAINT "Planting_taskId_Task_id_fk" FOREIGN KEY ("taskId") REFERENCES public."Task"(id);

ALTER TABLE ONLY public."ProductCategory"
    ADD CONSTRAINT "ProductCategory_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."ProductCategory"
    ADD CONSTRAINT "ProductCategory_parentId_ProductCategory_id_fk" FOREIGN KEY ("parentId") REFERENCES public."ProductCategory"(id);

ALTER TABLE ONLY public."ProductCategory"
    ADD CONSTRAINT "ProductCategory_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES public."SpendingCategory"(id);

ALTER TABLE ONLY public."ProductConversionCoverage"
    ADD CONSTRAINT "ProductConversionCoverage_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."ProductReadSnapshot"
    ADD CONSTRAINT "ProductReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."ProductUnitMapping"
    ADD CONSTRAINT "ProductUnitMapping_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."Product"
    ADD CONSTRAINT "Product_brandId_Vendor_id_fk" FOREIGN KEY ("brandId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."Product"
    ADD CONSTRAINT "Product_categoryId_ProductCategory_id_fk" FOREIGN KEY ("categoryId") REFERENCES public."ProductCategory"(id);

ALTER TABLE ONLY public."Product"
    ADD CONSTRAINT "Product_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Product"
    ADD CONSTRAINT "Product_growsPlantId_Plant_id_fk" FOREIGN KEY ("growsPlantId") REFERENCES public."Plant"(id);

ALTER TABLE ONLY public."Product"
    ADD CONSTRAINT "Product_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES public."Ingredient"(id);

ALTER TABLE ONLY public."ProjectReadSnapshot"
    ADD CONSTRAINT "ProjectReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."Project"
    ADD CONSTRAINT "Project_assigneeId_LedgerParty_id_fk" FOREIGN KEY ("assigneeId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Project"
    ADD CONSTRAINT "Project_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Project"
    ADD CONSTRAINT "Project_parentProjectId_Project_id_fk" FOREIGN KEY ("parentProjectId") REFERENCES public."Project"(id);

ALTER TABLE ONLY public."PurchasePaymentEvidence"
    ADD CONSTRAINT "PurchasePaymentEvidence_orderObservationId_SourceOrderObservati" FOREIGN KEY ("orderObservationId") REFERENCES public."SourceOrderObservation"(id);

ALTER TABLE ONLY public."PurchasePaymentEvidence"
    ADD CONSTRAINT "PurchasePaymentEvidence_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."PurchasePaymentEvidence"
    ADD CONSTRAINT "PurchasePaymentEvidence_sourceClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("sourceClaimId") REFERENCES public."ImportSourceClaim"(id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_defaultProjectId_Project_id_fk" FOREIGN KEY ("defaultProjectId") REFERENCES public."Project"(id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_purchaserOverrideId_LedgerParty_id_fk" FOREIGN KEY ("purchaserOverrideId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES public."SpendingCategory"(id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES public."VendorAccount"(id);

ALTER TABLE ONLY public."Purchase"
    ADD CONSTRAINT "Purchase_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."QualitySnapshot"
    ADD CONSTRAINT "QualitySnapshot_entity_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."RecipeSectionIngredient"
    ADD CONSTRAINT "RecipeSectionIngredient_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES public."Ingredient"(id);

ALTER TABLE ONLY public."RecipeSectionIngredient"
    ADD CONSTRAINT "RecipeSectionIngredient_recipeSectionId_RecipeSection_id_fk" FOREIGN KEY ("recipeSectionId") REFERENCES public."RecipeSection"(id);

ALTER TABLE ONLY public."RecipeSection"
    ADD CONSTRAINT "RecipeSection_recipeId_Recipe_id_fk" FOREIGN KEY ("recipeId") REFERENCES public."Recipe"(id);

ALTER TABLE ONLY public."Recipe"
    ADD CONSTRAINT "Recipe_cookbookId_Cookbook_id_fk" FOREIGN KEY ("cookbookId") REFERENCES public."Cookbook"(id);

ALTER TABLE ONLY public."Recipe"
    ADD CONSTRAINT "Recipe_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Recipe"
    ADD CONSTRAINT "Recipe_forkedFromRecipeId_Recipe_id_fk" FOREIGN KEY ("forkedFromRecipeId") REFERENCES public."Recipe"(id);

ALTER TABLE ONLY public."RunControlEvent"
    ADD CONSTRAINT "RunControlEvent_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."RunOperation"
    ADD CONSTRAINT "RunOperation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."RunPushRegistration"
    ADD CONSTRAINT "RunPushRegistration_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES public."Device"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."RunPushRegistration"
    ADD CONSTRAINT "RunPushRegistration_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."RunStep"
    ADD CONSTRAINT "RunStep_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES public."user"(id);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_parentRunId_Run_id_fk" FOREIGN KEY ("parentRunId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_predecessorRunId_Run_id_fk" FOREIGN KEY ("predecessorRunId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES public."VendorAccount"(id);

ALTER TABLE ONLY public."Run"
    ADD CONSTRAINT "Run_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."SearchDocument"
    ADD CONSTRAINT "SearchDocument_entity_fk" FOREIGN KEY ("entityId", "entityKind") REFERENCES public."Entity"(id, kind);

ALTER TABLE ONLY public."ShipmentObservationCapture"
    ADD CONSTRAINT "ShipmentObservationCapture_captureId_ShipmentSourceCapture_id_f" FOREIGN KEY ("captureId") REFERENCES public."ShipmentSourceCapture"(id);

ALTER TABLE ONLY public."ShipmentObservationCapture"
    ADD CONSTRAINT "ShipmentObservationCapture_observationId_ShipmentObservation_id" FOREIGN KEY ("observationId") REFERENCES public."ShipmentObservation"(id);

ALTER TABLE ONLY public."ShipmentObservation"
    ADD CONSTRAINT "ShipmentObservation_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES public."Shipment"(id);

ALTER TABLE ONLY public."ShipmentObservation"
    ADD CONSTRAINT "ShipmentObservation_sourceCaptureId_ShipmentSourceCapture_id_fk" FOREIGN KEY ("sourceCaptureId") REFERENCES public."ShipmentSourceCapture"(id);

ALTER TABLE ONLY public."ShipmentObservation"
    ADD CONSTRAINT "ShipmentObservation_sourcePackageId_ShipmentSourcePackage_id_fk" FOREIGN KEY ("sourcePackageId") REFERENCES public."ShipmentSourcePackage"(id);

ALTER TABLE ONLY public."ShipmentObservation"
    ADD CONSTRAINT "ShipmentObservation_supersededById_ShipmentObservation_id_fk" FOREIGN KEY ("supersededById") REFERENCES public."ShipmentObservation"(id);

ALTER TABLE ONLY public."ShipmentReadSnapshot"
    ADD CONSTRAINT "ShipmentReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId", kind) REFERENCES public."Entity"(id, kind) ON DELETE CASCADE;

ALTER TABLE ONLY public."ShipmentSourceCapture"
    ADD CONSTRAINT "ShipmentSourceCapture_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES public."user"(id);

ALTER TABLE ONLY public."ShipmentSourceCapture"
    ADD CONSTRAINT "ShipmentSourceCapture_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."ShipmentSourcePackage"
    ADD CONSTRAINT "ShipmentSourcePackage_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES public."Shipment"(id);

ALTER TABLE ONLY public."Shipment"
    ADD CONSTRAINT "Shipment_carrierId_Vendor_id_fk" FOREIGN KEY ("carrierId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."Shipment"
    ADD CONSTRAINT "Shipment_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Shipment"
    ADD CONSTRAINT "Shipment_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."SourceObservationAnnotation"
    ADD CONSTRAINT "SourceObservationAnnotation_accountId_FinancialAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES public."FinancialAccount"(id);

ALTER TABLE ONLY public."SourceObservationAnnotation"
    ADD CONSTRAINT "SourceObservationAnnotation_observationId_SourceTransactionReco" FOREIGN KEY ("observationId") REFERENCES public."SourceTransactionRecord"(id);

ALTER TABLE ONLY public."SourceObservationAnnotation"
    ADD CONSTRAINT "SourceObservationAnnotation_supersededByObservationId_SourceTra" FOREIGN KEY ("supersededByObservationId") REFERENCES public."SourceTransactionRecord"(id);

ALTER TABLE ONLY public."SourceObservationAnnotation"
    ADD CONSTRAINT "SourceObservationAnnotation_withdrawalImportId_TransactionImpor" FOREIGN KEY ("withdrawalImportId") REFERENCES public."TransactionImport"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_acceptedTransactionId_FinancialTransaction_id_" FOREIGN KEY ("acceptedTransactionId") REFERENCES public."FinancialTransaction"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_accountId_FinancialAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES public."FinancialAccount"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_currentObservationId_SourceTransactionRecord_i" FOREIGN KEY ("currentObservationId") REFERENCES public."SourceTransactionRecord"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_head_membership_fk" FOREIGN KEY ("currentObservationId", id) REFERENCES public."SourceTransactionRecord"(id, "occurrenceId");

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_physicalImportId_TransactionImport_id_fk" FOREIGN KEY ("physicalImportId") REFERENCES public."TransactionImport"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_replacementObservationId_SourceTransactionReco" FOREIGN KEY ("replacementObservationId") REFERENCES public."SourceTransactionRecord"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_replacement_membership_fk" FOREIGN KEY ("replacementObservationId", "supersededByOccurrenceId") REFERENCES public."SourceTransactionRecord"(id, "occurrenceId");

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_source_ExternalSource_slug_fk" FOREIGN KEY (source) REFERENCES public."ExternalSource"(slug) ON UPDATE CASCADE;

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_supersededByOccurrenceId_SourceOccurrence_id_f" FOREIGN KEY ("supersededByOccurrenceId") REFERENCES public."SourceOccurrence"(id);

ALTER TABLE ONLY public."SourceOccurrence"
    ADD CONSTRAINT "SourceOccurrence_withdrawalImportId_TransactionImport_id_fk" FOREIGN KEY ("withdrawalImportId") REFERENCES public."TransactionImport"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES public."Email"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_primaryDocumentImageId_Image_id_fk" FOREIGN KEY ("primaryDocumentImageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES public."Purchase"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_screenshotImageId_Image_id_fk" FOREIGN KEY ("screenshotImageId") REFERENCES public."Image"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_sourceClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("sourceClaimId") REFERENCES public."ImportSourceClaim"(id);

ALTER TABLE ONLY public."SourceOrderObservation"
    ADD CONSTRAINT "SourceOrderObservation_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."SourceTransactionRecord"
    ADD CONSTRAINT "SourceTransactionRecord_batchId_TransactionImport_id_fk" FOREIGN KEY ("batchId") REFERENCES public."TransactionImport"(id);

ALTER TABLE ONLY public."SourceTransactionRecord"
    ADD CONSTRAINT "SourceTransactionRecord_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."SourceTransactionRecord"
    ADD CONSTRAINT "SourceTransactionRecord_occurrenceId_SourceOccurrence_id_fk" FOREIGN KEY ("occurrenceId") REFERENCES public."SourceOccurrence"(id);

ALTER TABLE ONLY public."SourceTransactionRecord"
    ADD CONSTRAINT "SourceTransactionRecord_source_ExternalSource_slug_fk" FOREIGN KEY (source) REFERENCES public."ExternalSource"(slug) ON UPDATE CASCADE;

ALTER TABLE ONLY public."SpendingCategory"
    ADD CONSTRAINT "SpendingCategory_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."SpendingCategory"
    ADD CONSTRAINT "SpendingCategory_parentId_SpendingCategory_id_fk" FOREIGN KEY ("parentId") REFERENCES public."SpendingCategory"(id);

ALTER TABLE ONLY public."Suggestion"
    ADD CONSTRAINT "Suggestion_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Suggestion"
    ADD CONSTRAINT "Suggestion_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES public."Run"(id) ON DELETE SET NULL;

ALTER TABLE ONLY public."Task"
    ADD CONSTRAINT "Task_assigneeId_LedgerParty_id_fk" FOREIGN KEY ("assigneeId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."Task"
    ADD CONSTRAINT "Task_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."Task"
    ADD CONSTRAINT "Task_parentTaskId_Task_id_fk" FOREIGN KEY ("parentTaskId") REFERENCES public."Task"(id);

ALTER TABLE ONLY public."Task"
    ADD CONSTRAINT "Task_projectId_Project_id_fk" FOREIGN KEY ("projectId") REFERENCES public."Project"(id);

ALTER TABLE ONLY public."Task"
    ADD CONSTRAINT "Task_subjectProductId_Product_id_fk" FOREIGN KEY ("subjectProductId") REFERENCES public."Product"(id);

ALTER TABLE ONLY public."TransactionImportRecord"
    ADD CONSTRAINT "TransactionImportRecord_importId_TransactionImport_id_fk" FOREIGN KEY ("importId") REFERENCES public."TransactionImport"(id);

ALTER TABLE ONLY public."TransactionImportRecord"
    ADD CONSTRAINT "TransactionImportRecord_statementRowId_SourceTransactionRecord_" FOREIGN KEY ("statementRowId") REFERENCES public."SourceTransactionRecord"(id);

ALTER TABLE ONLY public."TransactionImport"
    ADD CONSTRAINT "TransactionImport_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."TransactionImport"
    ADD CONSTRAINT "TransactionImport_source_ExternalSource_slug_fk" FOREIGN KEY (source) REFERENCES public."ExternalSource"(slug) ON UPDATE CASCADE;

ALTER TABLE ONLY public."VendorAccount"
    ADD CONSTRAINT "VendorAccount_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public."VendorAccount"
    ADD CONSTRAINT "VendorAccount_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES public."LedgerParty"(id);

ALTER TABLE ONLY public."VendorAccount"
    ADD CONSTRAINT "VendorAccount_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES public."Vendor"(id);

ALTER TABLE ONLY public."Vendor"
    ADD CONSTRAINT "Vendor_defaultSpendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("defaultSpendingCategoryId") REFERENCES public."SpendingCategory"(id);

ALTER TABLE ONLY public."Vendor"
    ADD CONSTRAINT "Vendor_entity_identity_fk" FOREIGN KEY (id, shortcode) REFERENCES public."Entity"(id, shortcode);

ALTER TABLE ONLY public.account
    ADD CONSTRAINT account_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.apikey
    ADD CONSTRAINT apikey_reference_id_user_id_fk FOREIGN KEY (reference_id) REFERENCES public."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_access_token
    ADD CONSTRAINT oauth_access_token_client_id_oauth_client_client_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_client(client_id);

ALTER TABLE ONLY public.oauth_access_token
    ADD CONSTRAINT oauth_access_token_refresh_id_oauth_refresh_token_id_fk FOREIGN KEY (refresh_id) REFERENCES public.oauth_refresh_token(id);

ALTER TABLE ONLY public.oauth_access_token
    ADD CONSTRAINT oauth_access_token_session_id_session_id_fk FOREIGN KEY (session_id) REFERENCES public.session(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.oauth_access_token
    ADD CONSTRAINT oauth_access_token_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id);

ALTER TABLE ONLY public.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_client_id_oauth_client_client_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_client(client_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_resource_id_oauth_resource_identifier_fk FOREIGN KEY (resource_id) REFERENCES public.oauth_resource(identifier) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_client
    ADD CONSTRAINT oauth_client_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id);

ALTER TABLE ONLY public.oauth_consent
    ADD CONSTRAINT oauth_consent_client_id_oauth_client_client_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_client(client_id);

ALTER TABLE ONLY public.oauth_consent
    ADD CONSTRAINT oauth_consent_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id);

ALTER TABLE ONLY public.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_client_id_oauth_client_client_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_client(client_id);

ALTER TABLE ONLY public.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_session_id_session_id_fk FOREIGN KEY (session_id) REFERENCES public.session(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id);

ALTER TABLE ONLY public.passkey
    ADD CONSTRAINT passkey_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;

-- Neon diagnostics are host-specific; local pgvector Postgres has no neon extension.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'neon') THEN
    CREATE EXTENSION IF NOT EXISTS neon;
  ELSE
    RAISE NOTICE 'Skipping neon diagnostics: extension unavailable on this host';
  END IF;
END
$$;

-- Fresh-install system identity and Generic Brand with its indexed address.
INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at)
VALUES ('cubby-system', 'Cubby system', 'cubby-system@system.invalid', false, now(), now());

INSERT INTO public."Entity" (id, kind, shortcode)
VALUES (md5('cubby:vendor:generic-unbranded')::uuid, 'vendor', 'VEN-22222');

INSERT INTO public."Vendor" (id, shortcode, name, "systemKey")
SELECT id, shortcode, 'Generic / Unbranded', 'generic-unbranded'
FROM public."Entity" WHERE id = md5('cubby:vendor:generic-unbranded')::uuid;

INSERT INTO public."FactKey" (key, "factKind", "factId")
SELECT 'index:vendor.name:generic / unbranded', 'index:Vendor', id::text
FROM public."Vendor" WHERE "systemKey" = 'generic-unbranded';

INSERT INTO public."RecordKey" ("scopeKind", "scopeKey", entity, "naturalKey", "entityId")
SELECT 'fields', 'vendor:' || id, 'vendor', 'legacy:' || id, id
FROM public."Vendor" WHERE "systemKey" = 'generic-unbranded';

INSERT INTO public."ScopeState" ("scopeKind", "scopeKey", version, rules, stage)
SELECT 'fields', 'vendor:' || id, 0, '', 'done'
FROM public."Vendor" WHERE "systemKey" = 'generic-unbranded';

INSERT INTO public."Pass" (name, key, cursor, "doneAt")
VALUES (
    'derived.snapshot', 'default',
    '{"error":null,"pages":0,"target":null,"afterId":null,"cleanAt":null,"history":[],
      "failures":0,"startedAt":null,"finishedAt":null,"durationsMs":[],"failedPages":0,
      "passFailures":0,"cursorAttempts":0,"processedRecords":0}'::jsonb
      || jsonb_build_object('lastMovementAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    now()
);
