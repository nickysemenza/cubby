/**
 * Synchronous statement-level triggers keeping `"DecisionCurrentState"` equal
 * to the newest row per `(subject, channel, slot)` in the `"Decision"` table.
 *
 * Serialization:
 * - Each `AFTER INSERT / UPDATE / DELETE` statement trigger gathers all
 *   distinct affected `(subject, channel, slot)` keys from transition tables,
 *   sorts them by their 64-bit advisory lock key ascending, acquires every
 *   slot's transaction advisory lock in that global order, and refreshes each
 *   slot unconditionally via `UPDATE`-then-`INSERT ... ON CONFLICT DO UPDATE`.
 * - For `INSERT ... ON CONFLICT DO UPDATE` statements, PostgreSQL executes
 *   `BEFORE INSERT`, then `AFTER UPDATE`, then `AFTER INSERT`. Tracking insert
 *   depth in transaction-local GUCs lets `AFTER UPDATE` defer its affected
 *   slots to `AFTER INSERT` so the entire upsert acquires all updated and
 *   inserted slot locks in ONE globally sorted pass (eliminating opposing
 *   upsert deadlocks).
 * - Because `"DecisionCurrentState"."decisionId"` holds no FK constraint back
 *   to `"Decision"(id)`, refreshing a slot after deleting its winner never
 *   takes a `FOR KEY SHARE` lock on a runner-up row that a concurrent
 *   transaction may already be deleting.
 * - `AFTER TRUNCATE` executes `TRUNCATE TABLE "DecisionCurrentState"` (rather
 *   than MVCC `DELETE`) so a `REPEATABLE READ` truncate never leaves behind
 *   concurrently committed projection rows.
 */
export function decisionCurrentStateDdl(): string {
  return `CREATE OR REPLACE FUNCTION decision_current_state_slot_lock_key(
  p_subject text,
  p_channel text,
  p_slot text
) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT hashtextextended(
    jsonb_build_array('decision-slot', p_subject, p_channel, p_slot)::text,
    0
  )
$$;

CREATE OR REPLACE FUNCTION decision_current_state_refresh_slot(
  p_subject text,
  p_channel text,
  p_slot text
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  latest "Decision"%ROWTYPE;
  colon_pos integer;
  subj_type text;
  subj_key text;
BEGIN
  PERFORM pg_advisory_xact_lock(
    decision_current_state_slot_lock_key(p_subject, p_channel, p_slot)
  );

  SELECT * INTO latest
  FROM "Decision"
  WHERE subject = p_subject AND channel = p_channel AND slot = p_slot
  ORDER BY at DESC, id DESC
  LIMIT 1;

  IF NOT FOUND THEN
    DELETE FROM "DecisionCurrentState"
    WHERE subject = p_subject AND channel = p_channel AND slot = p_slot;
  ELSE
    colon_pos := position(':' IN latest.subject);
    subj_type := CASE WHEN colon_pos > 0 THEN left(latest.subject, colon_pos - 1) ELSE latest.subject END;
    subj_key := CASE WHEN colon_pos > 0 THEN substring(latest.subject FROM colon_pos + 1) ELSE '' END;
    UPDATE "DecisionCurrentState" SET
      "subjectType" = subj_type,
      "subjectKey" = subj_key,
      "decisionId" = latest.id,
      field = latest.field,
      kind = latest.kind,
      value = latest.value,
      other = latest.other,
      "actorKind" = latest."actorKind",
      "actorId" = latest."actorId",
      "proposalHash" = latest."proposalHash",
      at = latest.at
    WHERE subject = p_subject AND channel = p_channel AND slot = p_slot;
    IF NOT FOUND THEN
      INSERT INTO "DecisionCurrentState" (
        subject, channel, slot, "subjectType", "subjectKey", "decisionId",
        field, kind, value, other, "actorKind", "actorId", "proposalHash", at
      ) VALUES (
        latest.subject, latest.channel, latest.slot, subj_type, subj_key, latest.id,
        latest.field, latest.kind, latest.value, latest.other, latest."actorKind", latest."actorId", latest."proposalHash", latest.at
      )
      ON CONFLICT (subject, channel, slot) DO UPDATE SET
        "subjectType" = EXCLUDED."subjectType",
        "subjectKey" = EXCLUDED."subjectKey",
        "decisionId" = EXCLUDED."decisionId",
        field = EXCLUDED.field,
        kind = EXCLUDED.kind,
        value = EXCLUDED.value,
        other = EXCLUDED.other,
        "actorKind" = EXCLUDED."actorKind",
        "actorId" = EXCLUDED."actorId",
        "proposalHash" = EXCLUDED."proposalHash",
        at = EXCLUDED.at;
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  depth integer := coalesce(nullif(current_setting('cubby.decision_insert_depth', true), '')::integer, 0);
BEGIN
  PERFORM set_config('cubby.decision_insert_depth', (depth + 1)::text, true);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_after_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  depth integer := greatest(
    coalesce(nullif(current_setting('cubby.decision_insert_depth', true), '')::integer, 1) - 1,
    0
  );
  pending jsonb := '[]'::jsonb;
  rec record;
BEGIN
  PERFORM set_config('cubby.decision_insert_depth', depth::text, true);
  IF depth = 0 THEN
    pending := coalesce(nullif(current_setting('cubby.decision_pending_slots', true), '')::jsonb, '[]'::jsonb);
    PERFORM set_config('cubby.decision_pending_slots', '[]', true);
  END IF;
  FOR rec IN
    SELECT DISTINCT
      subject,
      channel,
      slot,
      decision_current_state_slot_lock_key(subject, channel, slot) AS lock_key
    FROM (
      SELECT subject, channel, slot FROM new_rows
      UNION
      SELECT elem->>'s' AS subject, elem->>'c' AS channel, elem->>'k' AS slot
      FROM jsonb_array_elements(pending) AS elem
    ) affected
    ORDER BY lock_key ASC, subject ASC, channel ASC, slot ASC
  LOOP
    PERFORM pg_advisory_xact_lock(rec.lock_key);
  END LOOP;
  FOR rec IN
    SELECT DISTINCT
      subject,
      channel,
      slot,
      decision_current_state_slot_lock_key(subject, channel, slot) AS lock_key
    FROM (
      SELECT subject, channel, slot FROM new_rows
      UNION
      SELECT elem->>'s' AS subject, elem->>'c' AS channel, elem->>'k' AS slot
      FROM jsonb_array_elements(pending) AS elem
    ) affected
    ORDER BY lock_key ASC, subject ASC, channel ASC, slot ASC
  LOOP
    PERFORM decision_current_state_refresh_slot(rec.subject, rec.channel, rec.slot);
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_after_update() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  depth integer := coalesce(nullif(current_setting('cubby.decision_insert_depth', true), '')::integer, 0);
  pending jsonb;
  extra jsonb;
  rec record;
BEGIN
  IF depth > 0 THEN
    pending := coalesce(nullif(current_setting('cubby.decision_pending_slots', true), '')::jsonb, '[]'::jsonb);
    SELECT coalesce(jsonb_agg(jsonb_build_object('s', subject, 'c', channel, 'k', slot)), '[]'::jsonb)
    INTO extra
    FROM (
      SELECT subject, channel, slot FROM old_rows
      UNION
      SELECT subject, channel, slot FROM new_rows
    ) affected;
    PERFORM set_config('cubby.decision_pending_slots', (pending || extra)::text, true);
    RETURN NULL;
  END IF;
  FOR rec IN
    SELECT DISTINCT
      subject,
      channel,
      slot,
      decision_current_state_slot_lock_key(subject, channel, slot) AS lock_key
    FROM (
      SELECT subject, channel, slot FROM old_rows
      UNION
      SELECT subject, channel, slot FROM new_rows
    ) affected
    ORDER BY lock_key ASC, subject ASC, channel ASC, slot ASC
  LOOP
    PERFORM pg_advisory_xact_lock(rec.lock_key);
  END LOOP;
  FOR rec IN
    SELECT DISTINCT
      subject,
      channel,
      slot,
      decision_current_state_slot_lock_key(subject, channel, slot) AS lock_key
    FROM (
      SELECT subject, channel, slot FROM old_rows
      UNION
      SELECT subject, channel, slot FROM new_rows
    ) affected
    ORDER BY lock_key ASC, subject ASC, channel ASC, slot ASC
  LOOP
    PERFORM decision_current_state_refresh_slot(rec.subject, rec.channel, rec.slot);
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_after_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT DISTINCT
      subject,
      channel,
      slot,
      decision_current_state_slot_lock_key(subject, channel, slot) AS lock_key
    FROM old_rows
    ORDER BY lock_key ASC, subject ASC, channel ASC, slot ASC
  LOOP
    PERFORM pg_advisory_xact_lock(rec.lock_key);
  END LOOP;
  FOR rec IN
    SELECT DISTINCT
      subject,
      channel,
      slot,
      decision_current_state_slot_lock_key(subject, channel, slot) AS lock_key
    FROM old_rows
    ORDER BY lock_key ASC, subject ASC, channel ASC, slot ASC
  LOOP
    PERFORM decision_current_state_refresh_slot(rec.subject, rec.channel, rec.slot);
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_after_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE TABLE "DecisionCurrentState";
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER "Decision_current_state_before_insert"
  BEFORE INSERT ON "Decision"
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_before_insert();

CREATE OR REPLACE TRIGGER "Decision_current_state_insert"
  AFTER INSERT ON "Decision"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_insert();

CREATE OR REPLACE TRIGGER "Decision_current_state_update"
  AFTER UPDATE ON "Decision"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_update();

CREATE OR REPLACE TRIGGER "Decision_current_state_delete"
  AFTER DELETE ON "Decision"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_delete();

CREATE OR REPLACE TRIGGER "Decision_current_state_truncate"
  AFTER TRUNCATE ON "Decision"
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_truncate();`;
}
