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
--> statement-breakpoint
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
      (p_first <= w.last_day + 60 AND w.first_day <= p_last + 60))
  GROUP BY s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shipment_identity_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lock_keys text[];
  held_keys text[];
  missing_keys text[];
  lock_mode text;
  k text;
  lock_tag text;
  target_ids uuid[];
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

  IF TG_TABLE_NAME = 'Shipment' THEN
    SELECT array_agg(tk ORDER BY tk COLLATE "C") INTO lock_keys
    FROM (
      SELECT DISTINCT shipment_tracking_key(raw_num) AS tk
      FROM (
        SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW."trackingNumber" END AS raw_num
        UNION ALL
        SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD."trackingNumber" END
        UNION ALL
        SELECT ref->>'trackingNumber'
        FROM jsonb_array_elements(
          CASE WHEN TG_OP <> 'DELETE' AND jsonb_typeof(NEW."extraTrackingNumbers") = 'array'
            THEN NEW."extraTrackingNumbers" ELSE '[]'::jsonb END
        ) ref
        UNION ALL
        SELECT ref->>'trackingNumber'
        FROM jsonb_array_elements(
          CASE WHEN TG_OP <> 'INSERT' AND jsonb_typeof(OLD."extraTrackingNumbers") = 'array'
            THEN OLD."extraTrackingNumbers" ELSE '[]'::jsonb END
        ) ref
      ) nums
      WHERE nullif(regexp_replace(raw_num, '[[:space:]]', '', 'g'), '') IS NOT NULL
    ) normalized
    WHERE tk IS NOT NULL AND tk <> '';

    IF lock_keys IS NULL OR array_length(lock_keys, 1) IS NULL THEN
      lock_keys := ARRAY['shipment:' || coalesce((CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END)::text, 'none')];
    END IF;
  ELSE
    target_ids := CASE
      WHEN TG_OP = 'UPDATE' THEN ARRAY[NEW."shipmentId", OLD."shipmentId"]
      WHEN TG_OP = 'DELETE' THEN ARRAY[OLD."shipmentId"]
      ELSE ARRAY[NEW."shipmentId"]
    END;

    SELECT array_agg(tk ORDER BY tk COLLATE "C") INTO lock_keys
    FROM (
      SELECT DISTINCT coalesce(k2."trackingKey", 'shipment:' || sid::text) AS tk
      FROM unnest(target_ids) AS sid
      LEFT JOIN "ShipmentTrackingKey" k2 ON k2."shipmentId" = sid
      WHERE sid IS NOT NULL
    ) resolved;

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
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_key_sync" ON "ShipmentObservation";
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_tracking_key_sync(uuid);
