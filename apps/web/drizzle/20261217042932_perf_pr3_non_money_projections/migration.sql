CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
CREATE TABLE "EntityKindCount" (
	"kind" text PRIMARY KEY,
	"liveCount" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "EntityKindCountDelta" (
	"id" bigserial PRIMARY KEY,
	"kind" text NOT NULL,
	"delta" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "CoachingReplayState" (
	"memberId" uuid PRIMARY KEY,
	"algorithmVersion" text NOT NULL,
	"lastComputedRevision" text,
	"computedThroughDate" text,
	"earliestDirtyDate" text,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "HealthDay" (
	"streamId" integer,
	"date" text,
	"sum" double precision DEFAULT 0 NOT NULL,
	"min" double precision,
	"max" double precision,
	"count" integer DEFAULT 0 NOT NULL,
	"stages" jsonb,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "HealthDay_pkey" PRIMARY KEY("streamId","date")
);
--> statement-breakpoint
CREATE TABLE "ShipmentTrackingKey" (
	"shipmentId" uuid,
	"trackingKey" text,
	"carrierKey" text,
	"firstDay" date,
	"lastDay" date,
	CONSTRAINT "ShipmentTrackingKey_pkey" PRIMARY KEY("shipmentId","trackingKey")
);
--> statement-breakpoint
CREATE TABLE "IngredientReadSnapshot" (
	"ingredientId" uuid PRIMARY KEY,
	"appearsInRecipesCount" integer DEFAULT 0 NOT NULL,
	"appearsInRecipesRefs" jsonb DEFAULT '[]' NOT NULL,
	"ownRecipeCount" integer DEFAULT 0 NOT NULL,
	"liveProductCount" integer DEFAULT 0 NOT NULL,
	"hasCompleteProduct" boolean DEFAULT false NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "VendorReadSnapshot" (
	"vendorId" uuid PRIMARY KEY,
	"brandSpendCents" bigint DEFAULT 0 NOT NULL,
	"brandCategoryCount" integer DEFAULT 0 NOT NULL,
	"purchasedBrandProductCount" integer DEFAULT 0 NOT NULL,
	"documentedPurchaseCount" integer DEFAULT 0 NOT NULL,
	"missingItemizationCount" integer DEFAULT 0 NOT NULL,
	"latestPurchaseDate" text,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "Shipment" ADD COLUMN "resolvedSellerVendorId" uuid;--> statement-breakpoint
ALTER TABLE "CoachingDailyState" ADD COLUMN "revision" text;--> statement-breakpoint
ALTER TABLE "CoachingDailyState" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "HealthStream" ADD COLUMN "daysRolledUp" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "expenseTotalCents" bigint;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "expenseCount" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "primaryGtin" text;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "locationName" text;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "latestPurchaseDate" text;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "quantityVarianceState" text;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "componentCount" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD COLUMN "listFactsComputedAt" timestamp;--> statement-breakpoint
DROP INDEX "SearchDocument_embedding_pending_idx";--> statement-breakpoint
CREATE INDEX "SearchDocument_embedding_pending_idx" ON "SearchDocument" ("updatedAt" DESC NULLS LAST,"id") WHERE "deletedAt" IS NULL AND "entityKind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'project', 'task', 'vendor', 'financialAccount', 'image', 'planting', 'gardenEntry', 'plant') AND ("embeddedTextHash" IS NULL OR ("embeddingTextHash" IS NOT NULL AND "embeddedTextHash" <> "embeddingTextHash"));--> statement-breakpoint
CREATE INDEX "Shipment_resolvedSellerVendor_idx" ON "Shipment" ("resolvedSellerVendorId") WHERE "deletedAt" IS NULL AND "resolvedSellerVendorId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Shipment_unlinked_unreviewed_idx" ON "Shipment" ("updatedAt","id") WHERE "deletedAt" IS NULL AND "purchaseId" IS NULL AND "purchaseAssociationReviewed" = false;--> statement-breakpoint
CREATE INDEX "EntityKindCountDelta_kind_idx" ON "EntityKindCountDelta" ("kind");--> statement-breakpoint
CREATE INDEX "HealthReading_stream_range_gist_idx" ON "HealthReading" USING gist ("streamId",tsrange("start", "end", '[]')) WHERE "label" IS NOT NULL AND "start" IS NOT NULL AND "end" IS NOT NULL AND "start" <= "end";--> statement-breakpoint
CREATE INDEX "EmailClassificationObservation_decision_created_idx" ON "EmailClassificationObservation" ("createdAt" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "application" IN ('applied', 'unverified');--> statement-breakpoint
CREATE INDEX "ShipmentTrackingKey_trackingKey_shipment_idx" ON "ShipmentTrackingKey" ("trackingKey","shipmentId");--> statement-breakpoint
ALTER TABLE "CoachingReplayState" ADD CONSTRAINT "CoachingReplayState_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "HealthDay" ADD CONSTRAINT "HealthDay_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingKey" ADD CONSTRAINT "ShipmentTrackingKey_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "IngredientReadSnapshot" ADD CONSTRAINT "IngredientReadSnapshot_ingredientId_Entity_id_fkey" FOREIGN KEY ("ingredientId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "VendorReadSnapshot" ADD CONSTRAINT "VendorReadSnapshot_vendorId_Entity_id_fkey" FOREIGN KEY ("vendorId") REFERENCES "Entity"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shipment_event_day(event jsonb) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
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
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shipment_carrier_key(code text) RETURNS text
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE identities AS (
    SELECT id, "mergedIntoId" FROM "Entity" WHERE shortcode = code AND kind = 'vendor'
    UNION ALL
    SELECT e.id, e."mergedIntoId" FROM "Entity" e JOIN identities i ON e.id = i."mergedIntoId"
  ) SELECT id::text FROM identities WHERE "mergedIntoId" IS NULL LIMIT 1
$$;
--> statement-breakpoint
-- Match the USPS package suffix without rewriting the label or original captures.
CREATE OR REPLACE FUNCTION shipment_tracking_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT regexp_replace(upper(regexp_replace(value, '[[:space:]]', '', 'g')),
    '^420[0-9]{5}(?:[0-9]{4})?(9[1-5](?:[0-9]{18,20}|[0-9]{24}))$', '\1');
$$;
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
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
    (p_first <= k."lastDay" + 60 AND k."firstDay" <= p_last + 60)
  GROUP BY s.id, s.shortcode, s."purchaseId", k."firstDay", k."lastDay"
$$;
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Shipment_identity_lock" ON "Shipment";
--> statement-breakpoint
CREATE TRIGGER "Shipment_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "Shipment"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock" ON "ShipmentObservation";
--> statement-breakpoint
CREATE TRIGGER "ShipmentObservation_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Shipment_tracking_key_sync" ON "Shipment";
--> statement-breakpoint
CREATE TRIGGER "Shipment_tracking_key_sync" AFTER INSERT OR UPDATE OR DELETE ON "Shipment"
  FOR EACH ROW EXECUTE FUNCTION shipment_tracking_key_sync_trigger();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_key_sync" ON "ShipmentObservation";
--> statement-breakpoint
CREATE TRIGGER "ShipmentObservation_tracking_key_sync" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  FOR EACH ROW EXECUTE FUNCTION shipment_tracking_key_sync_trigger();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Shipment_tracking_period_unique" ON "Shipment";
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "Shipment_tracking_period_unique" AFTER INSERT OR UPDATE ON "Shipment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_period_unique" ON "ShipmentObservation";
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "ShipmentObservation_tracking_period_unique" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION entity_kind_count_on_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "EntityKindCountDelta" (kind, delta)
  SELECT kind, count(*)::int
  FROM new_rows
  WHERE "deletedAt" IS NULL
  GROUP BY kind;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION entity_kind_count_on_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "EntityKindCountDelta" (kind, delta)
  SELECT kind, -count(*)::int
  FROM old_rows
  WHERE "deletedAt" IS NULL
  GROUP BY kind;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION entity_kind_count_on_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "EntityKindCountDelta" (kind, delta)
  SELECT kind, sum(delta)::int
  FROM (
    SELECT kind, -1 AS delta FROM old_rows WHERE "deletedAt" IS NULL
    UNION ALL
    SELECT kind, 1 AS delta FROM new_rows WHERE "deletedAt" IS NULL
  ) changes
  GROUP BY kind
  HAVING sum(delta) <> 0;
  RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Entity_kind_count_insert" ON "Entity";
--> statement-breakpoint
CREATE TRIGGER "Entity_kind_count_insert" AFTER INSERT ON "Entity"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_insert();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Entity_kind_count_delete" ON "Entity";
--> statement-breakpoint
CREATE TRIGGER "Entity_kind_count_delete" AFTER DELETE ON "Entity"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_delete();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Entity_kind_count_update" ON "Entity";
--> statement-breakpoint
CREATE TRIGGER "Entity_kind_count_update" AFTER UPDATE ON "Entity"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_update();
--> statement-breakpoint
SELECT shipment_tracking_key_sync(id) FROM "Shipment" WHERE "deletedAt" IS NULL;
--> statement-breakpoint
INSERT INTO "EntityKindCount" (kind, "liveCount")
SELECT kind, count(*)::int
FROM "Entity"
WHERE "deletedAt" IS NULL
GROUP BY kind
ON CONFLICT (kind) DO UPDATE SET "liveCount" = EXCLUDED."liveCount";
--> statement-breakpoint
UPDATE "Shipment" s
SET "resolvedSellerVendorId" = p."vendorId"
FROM "Purchase" p
WHERE s."purchaseId" = p.id
  AND s."deletedAt" IS NULL
  AND p."deletedAt" IS NULL
  AND p."vendorId" IS NOT NULL
  AND s."resolvedSellerVendorId" IS DISTINCT FROM p."vendorId";
--> statement-breakpoint
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
VALUES
  ('sweep:shipment.seller', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp() - interval '15 minutes'),
  ('sweep:ingredient.readSnapshot', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp() - interval '15 minutes'),
  ('sweep:vendor.readSnapshot', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp() - interval '15 minutes'),
  ('sweep:product.listFacts', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp() - interval '15 minutes')
ON CONFLICT (compute, "entityId") DO NOTHING;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "RecipeSectionIngredientOption_derived_capture_insert" ON "RecipeSectionIngredientOption";
--> statement-breakpoint
CREATE TRIGGER "RecipeSectionIngredientOption_derived_capture_insert" AFTER INSERT ON "RecipeSectionIngredientOption" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionIngredientId"}');
--> statement-breakpoint
DROP TRIGGER IF EXISTS "RecipeSectionIngredientOption_derived_capture_update" ON "RecipeSectionIngredientOption";
--> statement-breakpoint
CREATE TRIGGER "RecipeSectionIngredientOption_derived_capture_update" AFTER UPDATE ON "RecipeSectionIngredientOption" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionIngredientId"}');
--> statement-breakpoint
DROP TRIGGER IF EXISTS "RecipeSectionIngredientOption_derived_capture_delete" ON "RecipeSectionIngredientOption";
--> statement-breakpoint
CREATE TRIGGER "RecipeSectionIngredientOption_derived_capture_delete" AFTER DELETE ON "RecipeSectionIngredientOption" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionIngredientId"}');
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShopOrder_derived_capture_insert" ON "ShopOrder";
--> statement-breakpoint
CREATE TRIGGER "ShopOrder_derived_capture_insert" AFTER INSERT ON "ShopOrder" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","linkedPurchaseId","source","vendorId"}', '{}', '{"linkedPurchaseId"}');
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShopOrder_derived_capture_update" ON "ShopOrder";
--> statement-breakpoint
CREATE TRIGGER "ShopOrder_derived_capture_update" AFTER UPDATE ON "ShopOrder" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","linkedPurchaseId","source","vendorId"}', '{}', '{"linkedPurchaseId"}');
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShopOrder_derived_capture_delete" ON "ShopOrder";
--> statement-breakpoint
CREATE TRIGGER "ShopOrder_derived_capture_delete" AFTER DELETE ON "ShopOrder" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","linkedPurchaseId","source","vendorId"}', '{}', '{"linkedPurchaseId"}');