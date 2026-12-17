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

-- Maintain the reverse tracking-key index synchronously so identity candidate
-- probes hit btree ("trackingKey", "shipmentId") instead of scanning every Shipment.
CREATE OR REPLACE FUNCTION shipment_tracking_key_sync(p_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  live boolean;
  w record;
BEGIN
  DELETE FROM "ShipmentTrackingKey" WHERE "shipmentId" = p_id;
  SELECT EXISTS (SELECT 1 FROM "Shipment" s WHERE s.id = p_id AND s."deletedAt" IS NULL) INTO live;
  IF NOT live THEN RETURN; END IF;
  SELECT * INTO w FROM shipment_identity_window(p_id);
  INSERT INTO "ShipmentTrackingKey" ("shipmentId", "trackingKey", "carrierKey", "firstDay", "lastDay")
  SELECT
    p_id,
    r.tracking_key,
    max(r.carrier_key),
    w.first_day,
    w.last_day
  FROM (
    SELECT
      shipment_tracking_key(raw.number) AS tracking_key,
      shipment_carrier_key(raw.carrier) AS carrier_key
    FROM "Shipment" s
    LEFT JOIN "Vendor" v ON v.id = s."carrierId"
    CROSS JOIN LATERAL (
      SELECT s."trackingNumber" AS number, v.shortcode AS carrier
      UNION ALL
      SELECT ref->>'trackingNumber', ref->>'carrierId'
      FROM jsonb_array_elements(s."extraTrackingNumbers") ref
    ) raw
    WHERE s.id = p_id
      AND nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
  ) r
  WHERE r.tracking_key IS NOT NULL AND r.tracking_key <> ''
  GROUP BY r.tracking_key
  ON CONFLICT ("shipmentId", "trackingKey") DO UPDATE SET
    "carrierKey" = excluded."carrierKey",
    "firstDay" = excluded."firstDay",
    "lastDay" = excluded."lastDay";
END $$;

CREATE OR REPLACE FUNCTION shipment_tracking_key_sync_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE p_id uuid; ids uuid[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'Shipment' THEN
      IF (NEW."carrierId", NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
        IS NOT DISTINCT FROM (OLD."carrierId", OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN RETURN NULL; END IF;
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById") THEN RETURN NULL; END IF;
  END IF;
  IF TG_TABLE_NAME = 'Shipment' THEN
    IF TG_OP = 'DELETE' THEN ids := ARRAY[OLD.id];
    ELSE ids := ARRAY[NEW.id]; END IF;
  ELSIF TG_OP = 'UPDATE' THEN ids := ARRAY[NEW."shipmentId", OLD."shipmentId"];
  ELSIF TG_OP = 'DELETE' THEN ids := ARRAY[OLD."shipmentId"];
  ELSE ids := ARRAY[NEW."shipmentId"]; END IF;
  FOR p_id IN SELECT DISTINCT value FROM unnest(ids) value WHERE value IS NOT NULL
  LOOP
    PERFORM shipment_tracking_key_sync(p_id);
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION shipment_identity_candidates(p_refs jsonb, p_first date, p_last date)
RETURNS TABLE(id uuid, shortcode text, purchase_id uuid, first_day date, last_day date, carrier_conflict boolean)
LANGUAGE sql STABLE AS $$
  WITH probe AS (
    SELECT
      shipment_tracking_key(b->>'trackingNumber') AS tracking_key,
      b->>'carrier' AS carrier_key
    FROM jsonb_array_elements(p_refs) b
    WHERE nullif(regexp_replace(b->>'trackingNumber', '[[:space:]]', '', 'g'), '') IS NOT NULL
  )
  SELECT
    s.id,
    s.shortcode,
    s."purchaseId",
    k."firstDay" AS first_day,
    k."lastDay" AS last_day,
    bool_or(k."carrierKey" IS NOT NULL AND p.carrier_key IS NOT NULL AND k."carrierKey" <> p.carrier_key)
      AND NOT coalesce(bool_or(k."carrierKey" = p.carrier_key), false)
  FROM probe p
  JOIN "ShipmentTrackingKey" k ON k."trackingKey" = p.tracking_key
  JOIN "Shipment" s ON s.id = k."shipmentId" AND s."deletedAt" IS NULL
  WHERE p_first IS NULL OR k."firstDay" IS NULL OR
    (p_first <= k."lastDay" + ${SHIPMENT_IDENTITY_PERIOD_DAYS} AND k."firstDay" <= p_last + ${SHIPMENT_IDENTITY_PERIOD_DAYS})
  GROUP BY s.id, s.shortcode, s."purchaseId", k."firstDay", k."lastDay"
$$;

CREATE OR REPLACE FUNCTION shipment_identity_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lock_keys text[];
  k text;
  lock_tag text;
  target_shipment_id uuid;
BEGIN
  -- Non-identity metadata/seller updates cannot introduce tracking conflicts;
  -- skip per-key advisory locks and ShipmentIdentityLock writes entirely.
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'Shipment' THEN
      IF (NEW."carrierId", NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
        IS NOT DISTINCT FROM (OLD."carrierId", OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN
        RETURN NEW;
      END IF;
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById") THEN
      RETURN NEW;
    END IF;
  END IF;
  -- Shared coarse lock serializes only against whole-graph merges; distinct
  -- tracking keys proceed in parallel under lexicographically sorted fine locks.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0));
  IF TG_TABLE_NAME = 'Shipment' THEN
    SELECT array_agg(DISTINCT tk ORDER BY tk) INTO lock_keys
    FROM (
      SELECT shipment_tracking_key(raw_num) AS tk
      FROM (
        SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW."trackingNumber" END AS raw_num
        UNION ALL
        SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD."trackingNumber" END
        UNION ALL
        SELECT ref->>'trackingNumber'
        FROM jsonb_array_elements(CASE WHEN TG_OP <> 'DELETE' THEN NEW."extraTrackingNumbers" ELSE '[]'::jsonb END) ref
        UNION ALL
        SELECT ref->>'trackingNumber'
        FROM jsonb_array_elements(CASE WHEN TG_OP <> 'INSERT' THEN OLD."extraTrackingNumbers" ELSE '[]'::jsonb END) ref
      ) nums
      WHERE nullif(regexp_replace(raw_num, '[[:space:]]', '', 'g'), '') IS NOT NULL
    ) normalized
    WHERE tk IS NOT NULL AND tk <> '';
    target_shipment_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  ELSE
    target_shipment_id := CASE WHEN TG_OP = 'DELETE' THEN OLD."shipmentId" ELSE NEW."shipmentId" END;
    SELECT array_agg(DISTINCT k2."trackingKey" ORDER BY k2."trackingKey") INTO lock_keys
    FROM "ShipmentTrackingKey" k2
    WHERE k2."shipmentId" = target_shipment_id;
  END IF;

  IF lock_keys IS NULL OR array_length(lock_keys, 1) IS NULL THEN
    lock_keys := ARRAY['shipment:' || coalesce(target_shipment_id::text, 'none')];
  END IF;

  FOREACH k IN ARRAY lock_keys LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:' || k, 0));
    -- Advisory locks alone cannot refresh REPEATABLE READ snapshots. Updating a
    -- per-key row forces stale snapshots on the same tracking key to abort without
    -- serializing unrelated packages.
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
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById") THEN RETURN NULL; END IF;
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
CREATE TRIGGER "ShipmentObservation_tracking_key_sync" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  FOR EACH ROW EXECUTE FUNCTION shipment_tracking_key_sync_trigger();
DROP TRIGGER IF EXISTS "Shipment_tracking_period_unique" ON "Shipment";
CREATE CONSTRAINT TRIGGER "Shipment_tracking_period_unique" AFTER INSERT OR UPDATE ON "Shipment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_period_unique" ON "ShipmentObservation";
CREATE CONSTRAINT TRIGGER "ShipmentObservation_tracking_period_unique" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();`;
}
