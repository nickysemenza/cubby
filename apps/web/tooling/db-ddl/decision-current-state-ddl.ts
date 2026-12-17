/**
 * Synchronous triggers keeping `"DecisionCurrentState"` equal to the newest
 * row per `(subject, channel, slot)` in the `"Decision"` table.
 *
 * Serialization: `"Decision_current_state_lock"` takes a 64-bit per-slot
 * transaction advisory lock in `BEFORE INSERT OR UPDATE OR DELETE`, before any
 * `ON DELETE CASCADE` on `"DecisionCurrentState_decisionId_Decision_id_fkey"`
 * can lock `"DecisionCurrentState"`. Slot-moving updates lock the old and new
 * slot keys in ascending lock-key order. The `INSERT` upsert touches the
 * existing `"DecisionCurrentState"` tuple unconditionally so `REPEATABLE READ`
 * writers cannot commit a stale snapshot past a newer committed winner.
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

CREATE OR REPLACE FUNCTION decision_current_state_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  k_old bigint;
  k_new bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(
      decision_current_state_slot_lock_key(NEW.subject, NEW.channel, NEW.slot)
    );
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(
      decision_current_state_slot_lock_key(OLD.subject, OLD.channel, OLD.slot)
    );
    RETURN OLD;
  ELSE
    k_old := decision_current_state_slot_lock_key(OLD.subject, OLD.channel, OLD.slot);
    k_new := decision_current_state_slot_lock_key(NEW.subject, NEW.channel, NEW.slot);
    IF k_old = k_new THEN
      PERFORM pg_advisory_xact_lock(k_old);
    ELSIF k_old < k_new THEN
      PERFORM pg_advisory_xact_lock(k_old);
      PERFORM pg_advisory_xact_lock(k_new);
    ELSE
      PERFORM pg_advisory_xact_lock(k_new);
      PERFORM pg_advisory_xact_lock(k_old);
    END IF;
    RETURN NEW;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_upsert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  colon_pos integer := position(':' IN NEW.subject);
  subj_type text := CASE WHEN colon_pos > 0 THEN left(NEW.subject, colon_pos - 1) ELSE NEW.subject END;
  subj_key text := CASE WHEN colon_pos > 0 THEN substring(NEW.subject FROM colon_pos + 1) ELSE '' END;
BEGIN
  INSERT INTO "DecisionCurrentState" (
    subject, channel, slot, "subjectType", "subjectKey", "decisionId",
    field, kind, value, other, "actorKind", "actorId", "proposalHash", at
  ) VALUES (
    NEW.subject, NEW.channel, NEW.slot, subj_type, subj_key, NEW.id,
    NEW.field, NEW.kind, NEW.value, NEW.other, NEW."actorKind", NEW."actorId", NEW."proposalHash", NEW.at
  )
  ON CONFLICT (subject, channel, slot) DO UPDATE SET
    "subjectType" = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED."subjectType" ELSE "DecisionCurrentState"."subjectType" END,
    "subjectKey" = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED."subjectKey" ELSE "DecisionCurrentState"."subjectKey" END,
    "decisionId" = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED."decisionId" ELSE "DecisionCurrentState"."decisionId" END,
    field = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED.field ELSE "DecisionCurrentState".field END,
    kind = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED.kind ELSE "DecisionCurrentState".kind END,
    value = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED.value ELSE "DecisionCurrentState".value END,
    other = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED.other ELSE "DecisionCurrentState".other END,
    "actorKind" = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED."actorKind" ELSE "DecisionCurrentState"."actorKind" END,
    "actorId" = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED."actorId" ELSE "DecisionCurrentState"."actorId" END,
    "proposalHash" = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED."proposalHash" ELSE "DecisionCurrentState"."proposalHash" END,
    at = CASE
      WHEN (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId")
      THEN EXCLUDED.at ELSE "DecisionCurrentState".at END;
  RETURN NULL;
END $$;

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
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM decision_current_state_refresh_slot(OLD.subject, OLD.channel, OLD.slot);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION decision_current_state_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.subject IS DISTINCT FROM NEW.subject
     OR OLD.channel IS DISTINCT FROM NEW.channel
     OR OLD.slot IS DISTINCT FROM NEW.slot THEN
    PERFORM decision_current_state_refresh_slot(OLD.subject, OLD.channel, OLD.slot);
  END IF;
  PERFORM decision_current_state_refresh_slot(NEW.subject, NEW.channel, NEW.slot);
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER "Decision_current_state_lock"
  BEFORE INSERT OR UPDATE OR DELETE ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_lock();

CREATE OR REPLACE TRIGGER "Decision_current_state_insert"
  AFTER INSERT ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_upsert();

CREATE OR REPLACE TRIGGER "Decision_current_state_update"
  AFTER UPDATE ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_update();

CREATE OR REPLACE TRIGGER "Decision_current_state_delete"
  AFTER DELETE ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_delete();`;
}
