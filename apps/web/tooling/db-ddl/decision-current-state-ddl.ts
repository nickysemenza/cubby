/**
 * Synchronous triggers keeping `"DecisionCurrentState"` equal to the newest
 * row per `(subject, channel, slot)` in the append-only `"Decision"` table.
 */
export function decisionCurrentStateDdl(): string {
  return `CREATE OR REPLACE FUNCTION decision_current_state_upsert() RETURNS trigger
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
    at = EXCLUDED.at
  WHERE (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId");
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
