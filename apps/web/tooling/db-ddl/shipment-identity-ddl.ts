import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  SHIPMENT_TRACKING_KEY_SQL,
} from "@cubby/schemas/shipment-fields";
/** Shipment identity uses source-event days, never intake or cache timestamps. */
export function shipmentIdentityDdl(): string {
  return `CREATE OR REPLACE FUNCTION shipment_event_day(event jsonb) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF event->>'timeBasis' = 'estimate' THEN RETURN NULL; END IF;
  IF event->'time'->>'kind' = 'instant' THEN
    RETURN ((event->'time'->>'value')::timestamptz AT TIME ZONE 'America/Los_Angeles')::date;
  ELSIF event->'time'->>'kind' IN ('date', 'local') AND
      event->'time'->>'value' ~ '^\\d{4}-\\d{2}-\\d{2}($|T)' THEN
    RETURN left(event->'time'->>'value', 10)::date;
  END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION shipment_carrier_key(code text) RETURNS text
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE identities AS (
    SELECT id, "mergedIntoId" FROM "Entity" WHERE shortcode = code AND kind = 'vendor'
    UNION ALL
    SELECT e.id, e."mergedIntoId" FROM "Entity" e JOIN identities i ON e.id = i."mergedIntoId"
  ) SELECT id::text FROM identities WHERE "mergedIntoId" IS NULL LIMIT 1
$$;

-- Match the USPS package suffix without rewriting the label or original captures.
CREATE OR REPLACE FUNCTION shipment_tracking_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  ${SHIPMENT_TRACKING_KEY_SQL};
$$;

CREATE OR REPLACE FUNCTION shipment_tracking_refs(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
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

CREATE OR REPLACE FUNCTION shipment_identity_window(p_id uuid)
RETURNS TABLE(first_day date, last_day date) LANGUAGE sql STABLE AS $$
  SELECT coalesce(min(shipment_event_day(o.event)), min(n.day)),
    coalesce(max(shipment_event_day(o.event)), max(n.day))
  FROM "ShipmentObservation" o
  JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
  LEFT JOIN "Email" e ON e.id = c."emailId"
  CROSS JOIN LATERAL (SELECT CASE
    WHEN c.source->>'kind' = 'email' THEN (e."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date
    WHEN c.source->>'kind' IN ('sms_export', 'sms_message') THEN shipment_event_day(jsonb_build_object('time', c.source->'sentAt'))
    END AS day) n
  WHERE o."shipmentId" = p_id AND o."supersededById" IS NULL
$$;

-- Maintain the reverse tracking-key index synchronously on Shipment changes so
-- identity candidate probes narrow candidate Shipment IDs via btree
-- ("trackingKey", "shipmentId") instead of scanning every Shipment. Carrier
-- identity and event date windows are always evaluated canonically from
-- Shipment/ShipmentObservation/Email, never from lossy or cached columns.
CREATE OR REPLACE FUNCTION shipment_tracking_key_sync_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p_id uuid;
  live boolean;
  desired text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
      IS NOT DISTINCT FROM (OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN
      RETURN NULL;
    END IF;
  END IF;

  p_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  IF p_id IS NULL THEN RETURN NULL; END IF;

  SELECT EXISTS (SELECT 1 FROM "Shipment" s WHERE s.id = p_id AND s."deletedAt" IS NULL) INTO live;
  IF NOT live THEN
    DELETE FROM "ShipmentTrackingKey" WHERE "shipmentId" = p_id;
    RETURN NULL;
  END IF;

  SELECT coalesce(array_agg(tk ORDER BY tk COLLATE "C"), ARRAY[]::text[])
  INTO desired
  FROM (
    SELECT DISTINCT shipment_tracking_key(raw.number) AS tk
    FROM "Shipment" s
    CROSS JOIN LATERAL (
      SELECT s."trackingNumber" AS number
      UNION ALL
      SELECT ref->>'trackingNumber'
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(s."extraTrackingNumbers") = 'array'
          THEN s."extraTrackingNumbers" ELSE '[]'::jsonb END
      ) ref
    ) raw
    WHERE s.id = p_id
      AND nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
  ) normalized
  WHERE tk IS NOT NULL AND tk <> '';

  DELETE FROM "ShipmentTrackingKey"
  WHERE "shipmentId" = p_id
    AND NOT ("trackingKey" = ANY(desired));

  INSERT INTO "ShipmentTrackingKey" ("shipmentId", "trackingKey", "carrierKey", "firstDay", "lastDay")
  SELECT p_id, tk, NULL, NULL, NULL
  FROM unnest(desired) AS tk
  ON CONFLICT ("shipmentId", "trackingKey") DO NOTHING;

  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION shipment_identity_candidates(p_refs jsonb, p_first date, p_last date)
RETURNS TABLE(id uuid, shortcode text, purchase_id uuid, first_day date, last_day date, carrier_conflict boolean)
LANGUAGE sql STABLE AS $$
  WITH probe AS MATERIALIZED (
    SELECT
      shipment_tracking_key(b->>'trackingNumber') AS tracking_key,
      b->>'carrier' AS carrier_key
    FROM jsonb_array_elements(p_refs) b
    WHERE nullif(regexp_replace(b->>'trackingNumber', '[[:space:]]', '', 'g'), '') IS NOT NULL
  ),
  matched_shipments AS MATERIALIZED (
    SELECT DISTINCT k."shipmentId" AS id
    FROM "ShipmentTrackingKey" k
    WHERE k."trackingKey" = ANY(ARRAY(
      SELECT DISTINCT p.tracking_key
      FROM probe p
      WHERE p.tracking_key IS NOT NULL AND p.tracking_key <> ''
    ))
  )
  SELECT
    s.id,
    s.shortcode,
    s."purchaseId",
    w.first_day,
    w.last_day,
    bool_or(a->>'carrier' IS NOT NULL AND p.carrier_key IS NOT NULL AND a->>'carrier' <> p.carrier_key)
      AND NOT coalesce(bool_or(a->>'carrier' = p.carrier_key), false)
  FROM "Shipment" s
  CROSS JOIN LATERAL shipment_identity_window(s.id) w
  CROSS JOIN LATERAL jsonb_array_elements(shipment_tracking_refs(s.id)) a
  JOIN probe p ON a->>'trackingNumber' = p.tracking_key
  WHERE s.id = ANY(ARRAY(SELECT ms.id FROM matched_shipments ms))
    AND s."deletedAt" IS NULL
    AND (p_first IS NULL OR w.first_day IS NULL OR
      (p_first <= w.last_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS} AND w.first_day <= p_last + ${SHIPMENT_IDENTITY_PERIOD_DAYS}))
  GROUP BY s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day
$$;

CREATE OR REPLACE FUNCTION shipment_identity_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lock_keys text[];
  old_keys text[];
  new_keys text[];
  held_keys text[];
  missing_keys text[];
  lock_mode text;
  k text;
  lock_tag text;
  row_id uuid;
  target_ids uuid[];
BEGIN
  -- Direct SQL INSERT/UPDATE/DELETE on identity columns without lockShipmentWrites
  -- acquires the exclusive coarse lock at statement start, before PostgreSQL
  -- reads shipment keys or takes any target row locks. Skip if this transaction
  -- already holds shipment-evidence-intake (e.g. an older worker during rolling
  -- deploy that took a shared coarse lock without setting cubby.ship_lock_mode)
  -- so we never attempt a shared-to-exclusive lock upgrade (40P01).
  IF TG_LEVEL = 'STATEMENT' THEN
    IF coalesce(current_setting('cubby.ship_lock_mode', true), '') NOT IN ('per_key', 'exclusive') THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE pid = pg_backend_pid()
          AND locktype = 'advisory'
          AND objsubid = 1
          AND granted
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('shipment-evidence-intake', 0)
      ) THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0));
        PERFORM set_config('cubby.ship_lock_mode', 'exclusive', true);
      END IF;
    END IF;
    RETURN NULL;
  END IF;

  -- Non-identity metadata/seller updates cannot introduce tracking conflicts;
  -- skip per-key advisory locks and ShipmentIdentityLock writes entirely.
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'Shipment' THEN
      IF (NEW."carrierId", NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
        IS NOT DISTINCT FROM (OLD."carrierId", OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN
        RETURN NEW;
      END IF;
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById", NEW."sourceCaptureId")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById", OLD."sourceCaptureId") THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'Shipment' THEN
    row_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;

    IF TG_OP <> 'DELETE' THEN
      SELECT coalesce(array_agg(tk ORDER BY tk COLLATE "C"), ARRAY[]::text[]) INTO new_keys
      FROM (
        SELECT DISTINCT shipment_tracking_key(raw_num) AS tk
        FROM (
          SELECT NEW."trackingNumber" AS raw_num
          UNION ALL
          SELECT ref->>'trackingNumber'
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(NEW."extraTrackingNumbers") = 'array'
              THEN NEW."extraTrackingNumbers" ELSE '[]'::jsonb END
          ) ref
        ) nums
        WHERE nullif(regexp_replace(raw_num, '[[:space:]]', '', 'g'), '') IS NOT NULL
      ) normalized
      WHERE tk IS NOT NULL AND tk <> '';
    ELSE
      new_keys := ARRAY[]::text[];
    END IF;

    IF TG_OP <> 'INSERT' THEN
      SELECT coalesce(array_agg(tk ORDER BY tk COLLATE "C"), ARRAY[]::text[]) INTO old_keys
      FROM (
        SELECT DISTINCT shipment_tracking_key(raw_num) AS tk
        FROM (
          SELECT OLD."trackingNumber" AS raw_num
          UNION ALL
          SELECT ref->>'trackingNumber'
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(OLD."extraTrackingNumbers") = 'array'
              THEN OLD."extraTrackingNumbers" ELSE '[]'::jsonb END
          ) ref
        ) nums
        WHERE nullif(regexp_replace(raw_num, '[[:space:]]', '', 'g'), '') IS NOT NULL
      ) normalized
      WHERE tk IS NOT NULL AND tk <> '';
    ELSE
      old_keys := ARRAY[]::text[];
    END IF;

    SELECT coalesce(array_agg(tk ORDER BY tk COLLATE "C"), ARRAY[]::text[]) INTO lock_keys
    FROM (
      SELECT DISTINCT tk
      FROM unnest(array_cat(new_keys, old_keys)) AS tk
      WHERE tk IS NOT NULL AND tk <> ''
      UNION
      -- Include the shipment-level key whenever a row has no tracking keys or
      -- transitions between trackingless and tracked, matching concurrent
      -- ShipmentObservation writes on the trackingless state.
      SELECT 'shipment:' || coalesce(row_id::text, 'none')
      WHERE (cardinality(new_keys) = 0 AND cardinality(old_keys) = 0)
        OR (TG_OP = 'UPDATE' AND (cardinality(old_keys) = 0 OR cardinality(new_keys) = 0))
    ) combined;

    IF lock_keys IS NULL OR array_length(lock_keys, 1) IS NULL THEN
      lock_keys := ARRAY['shipment:' || coalesce(row_id::text, 'none')];
    END IF;
  ELSE
    target_ids := CASE
      WHEN TG_OP = 'UPDATE' THEN ARRAY[NEW."shipmentId", OLD."shipmentId"]
      WHEN TG_OP = 'DELETE' THEN ARRAY[OLD."shipmentId"]
      ELSE ARRAY[NEW."shipmentId"]
    END;

    -- Read both ShipmentTrackingKey and Shipment (including soft-deleted rows)
    -- so observation writes always share the same lock/revision key as a
    -- concurrent Shipment restore.
    SELECT array_agg(tk ORDER BY tk COLLATE "C") INTO lock_keys
    FROM (
      SELECT DISTINCT resolved.tk
      FROM (
        SELECT DISTINCT sid
        FROM unnest(target_ids) AS sid
        WHERE sid IS NOT NULL
      ) targets
      CROSS JOIN LATERAL (
        WITH per_shipment AS (
          SELECT k2."trackingKey" AS tk
          FROM "ShipmentTrackingKey" k2
          WHERE k2."shipmentId" = targets.sid
          UNION
          SELECT shipment_tracking_key(raw.number) AS tk
          FROM "Shipment" s
          CROSS JOIN LATERAL (
            SELECT s."trackingNumber" AS number
            UNION ALL
            SELECT ref->>'trackingNumber'
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(s."extraTrackingNumbers") = 'array'
                THEN s."extraTrackingNumbers" ELSE '[]'::jsonb END
            ) ref
          ) raw
          WHERE s.id = targets.sid
            AND nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
        )
        SELECT tk FROM per_shipment WHERE tk IS NOT NULL AND tk <> ''
        UNION ALL
        SELECT 'shipment:' || targets.sid::text
        WHERE NOT EXISTS (SELECT 1 FROM per_shipment WHERE tk IS NOT NULL AND tk <> '')
      ) resolved
    ) deduped;

    IF lock_keys IS NULL OR array_length(lock_keys, 1) IS NULL THEN
      lock_keys := ARRAY['shipment:none'];
    END IF;
  END IF;

  lock_mode := coalesce(current_setting('cubby.ship_lock_mode', true), '');

  IF lock_mode = 'exclusive' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0));
  ELSIF lock_mode = 'per_key' THEN
    held_keys := coalesce(
      string_to_array(nullif(current_setting('cubby.ship_locked_keys', true), ''), chr(10)),
      ARRAY[]::text[]
    );
    SELECT array_agg(tk ORDER BY tk COLLATE "C") INTO missing_keys
    FROM unnest(lock_keys) AS tk
    WHERE NOT (tk = ANY(held_keys));
    IF missing_keys IS NOT NULL AND array_length(missing_keys, 1) > 0 THEN
      RAISE EXCEPTION 'Shipment per-key lock set is incomplete'
        USING ERRCODE = 'P0001',
              CONSTRAINT = 'Shipment_lock_set_incomplete',
              DETAIL = array_to_string(missing_keys, chr(10));
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0));
    FOREACH k IN ARRAY lock_keys LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:' || k, 0));
    END LOOP;
  END IF;

  -- Advisory locks alone cannot refresh REPEATABLE READ snapshots. Updating a
  -- per-key row forces stale snapshots on the same tracking key to abort without
  -- serializing unrelated packages.
  FOREACH k IN ARRAY lock_keys LOOP
    lock_tag := 'cubby.ship_key_' || md5(k);
    IF current_setting(lock_tag, true) IS DISTINCT FROM txid_current()::text THEN
      INSERT INTO "ShipmentIdentityLock" (key, revision) VALUES ('tracking:' || k, 1)
        ON CONFLICT (key) DO UPDATE SET revision = "ShipmentIdentityLock".revision + 1;
      PERFORM set_config(lock_tag, txid_current()::text, true);
    END IF;
  END LOOP;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION shipment_identity_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE p_id uuid; ids uuid[]; refs jsonb; w record; other record;
BEGIN
  -- Metadata edits and unchanged replays cannot introduce another identity.
  -- Legacy evidence remains correctable without freezing Purchase/purpose/notes.
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'Shipment' THEN
      IF (NEW."carrierId", NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
        IS NOT DISTINCT FROM (OLD."carrierId", OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN RETURN NULL; END IF;
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById", NEW."sourceCaptureId")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById", OLD."sourceCaptureId") THEN RETURN NULL; END IF;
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
    IF w.first_day IS NULL OR w.last_day - w.first_day > ${SHIPMENT_IDENTITY_PERIOD_DAYS} THEN
      RAISE EXCEPTION 'Shipment tracking identity requires source-event dates within ${SHIPMENT_IDENTITY_PERIOD_DAYS} days'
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

DROP TRIGGER IF EXISTS "Shipment_identity_lock_stmt" ON "Shipment";
CREATE TRIGGER "Shipment_identity_lock_stmt"
  BEFORE INSERT OR UPDATE OF "carrierId", "trackingNumber", "extraTrackingNumbers", "deletedAt" OR DELETE ON "Shipment"
  FOR EACH STATEMENT EXECUTE FUNCTION shipment_identity_lock();
DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock_stmt" ON "ShipmentObservation";
CREATE TRIGGER "ShipmentObservation_identity_lock_stmt"
  BEFORE INSERT OR UPDATE OF event, "shipmentId", "supersededById", "sourceCaptureId" OR DELETE ON "ShipmentObservation"
  FOR EACH STATEMENT EXECUTE FUNCTION shipment_identity_lock();
DROP TRIGGER IF EXISTS "Shipment_identity_lock" ON "Shipment";
CREATE TRIGGER "Shipment_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "Shipment"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock" ON "ShipmentObservation";
CREATE TRIGGER "ShipmentObservation_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
DROP TRIGGER IF EXISTS "Shipment_tracking_key_sync" ON "Shipment";
CREATE TRIGGER "Shipment_tracking_key_sync" AFTER INSERT OR UPDATE OR DELETE ON "Shipment"
  FOR EACH ROW EXECUTE FUNCTION shipment_tracking_key_sync_trigger();
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_key_sync" ON "ShipmentObservation";
DROP TRIGGER IF EXISTS "Shipment_tracking_period_unique" ON "Shipment";
CREATE CONSTRAINT TRIGGER "Shipment_tracking_period_unique" AFTER INSERT OR UPDATE ON "Shipment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_period_unique" ON "ShipmentObservation";
CREATE CONSTRAINT TRIGGER "ShipmentObservation_tracking_period_unique" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();`;
}
