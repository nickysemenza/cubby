ALTER TABLE "DecisionCurrentState" DROP CONSTRAINT "DecisionCurrentState_decisionId_Decision_id_fkey";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_slot_lock_key(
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
--> statement-breakpoint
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  depth integer := coalesce(nullif(current_setting('cubby.decision_insert_depth', true), '')::integer, 0);
BEGIN
  PERFORM set_config('cubby.decision_insert_depth', (depth + 1)::text, true);
  RETURN NULL;
END $$;
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_after_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE TABLE "DecisionCurrentState";
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_before_insert"
  BEFORE INSERT ON "Decision"
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_before_insert();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_insert"
  AFTER INSERT ON "Decision"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_insert();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_update"
  AFTER UPDATE ON "Decision"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_update();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_delete"
  AFTER DELETE ON "Decision"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_delete();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_truncate"
  AFTER TRUNCATE ON "Decision"
  FOR EACH STATEMENT EXECUTE FUNCTION decision_current_state_after_truncate();
--> statement-breakpoint
DROP FUNCTION IF EXISTS decision_current_state_upsert();
--> statement-breakpoint
DROP FUNCTION IF EXISTS decision_current_state_update();
--> statement-breakpoint
DROP FUNCTION IF EXISTS decision_current_state_delete();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentObservationCapture_derived_capture_insert"
  AFTER INSERT ON "ShipmentObservationCapture"
  REFERENCING NEW TABLE AS derived_new
  FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"captureId","observationId"}', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentObservationCapture_derived_capture_update"
  AFTER UPDATE ON "ShipmentObservationCapture"
  REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new
  FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"captureId","observationId"}', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentObservationCapture_derived_capture_delete"
  AFTER DELETE ON "ShipmentObservationCapture"
  REFERENCING OLD TABLE AS derived_old
  FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"captureId","observationId"}', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentSourceCapture_derived_capture_insert"
  AFTER INSERT ON "ShipmentSourceCapture"
  REFERENCING NEW TABLE AS derived_new
  FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"checksum","emailId","searchText","shopOrderId","source"}', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentSourceCapture_derived_capture_update"
  AFTER UPDATE ON "ShipmentSourceCapture"
  REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new
  FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"checksum","emailId","searchText","shopOrderId","source"}', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentSourceCapture_derived_capture_delete"
  AFTER DELETE ON "ShipmentSourceCapture"
  REFERENCING OLD TABLE AS derived_old
  FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"checksum","emailId","searchText","shopOrderId","source"}', '{}', '{}');
--> statement-breakpoint
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, "dirtyAt")
SELECT
  'table:Purchase',
  prs."purchaseId",
  'update',
  ARRAY['purchaserOverrideId']::text[],
  now()
FROM "PurchaseReadSnapshot" prs
JOIN "Purchase" p ON p.id = prs."purchaseId" AND p."deletedAt" IS NULL
LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND va."deletedAt" IS NULL
WHERE prs."hasEmail" IS DISTINCT FROM EXISTS (
  SELECT 1
  FROM "EmailPurchaseLink" epl
  JOIN "Email" e ON e.id = epl."emailId" AND e."deletedAt" IS NULL
  WHERE epl."purchaseId" = p.id
    AND epl.kind IN ('accepted', 'linked')
    AND (
      coalesce(p."purchaserOverrideId", va."ledgerPartyId") IS NULL
      OR coalesce(p."purchaserOverrideId", va."ledgerPartyId") = e."ledgerPartyId"
    )
)
ON CONFLICT (compute, "entityId") DO UPDATE SET
  columns = CASE
    WHEN "DerivedDirtyTarget".columns IS NULL THEN NULL
    ELSE ARRAY(SELECT DISTINCT c FROM unnest("DerivedDirtyTarget".columns || EXCLUDED.columns) c)
  END,
  "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt");
