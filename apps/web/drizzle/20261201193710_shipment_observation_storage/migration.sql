-- Preserve published Shipments, snapshots and capture bytes under the same lock
-- as their dependent evidence, including retired packages and unbound captures.
LOCK TABLE "KeyRev", "Shipment", "ShipmentIdentityLock", "ShipmentObservation", "ShipmentObservationCapture", "ShipmentPackageObservation", "ShipmentReadSnapshot", "ShipmentSourceCapture", "ShipmentSourcePackage" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TEMP TABLE shipment_before ON COMMIT DROP AS
SELECT 'Shipment' AS predecessor, to_jsonb(r) AS row FROM "Shipment" r
UNION ALL
SELECT 'ShipmentReadSnapshot' AS predecessor, to_jsonb(r) AS row FROM "ShipmentReadSnapshot" r
UNION ALL
SELECT 'ShipmentSourceCapture' AS predecessor, to_jsonb(r) AS row FROM "ShipmentSourceCapture" r
UNION ALL
SELECT 'ShipmentPackageObservation' AS predecessor, to_jsonb(r) AS row FROM "ShipmentPackageObservation" r
UNION ALL
SELECT 'ShipmentSourcePackage' AS predecessor, to_jsonb(r) AS row FROM "ShipmentSourcePackage" r
UNION ALL
SELECT 'ShipmentObservation' AS predecessor, to_jsonb(r) AS row FROM "ShipmentObservation" r
UNION ALL
SELECT 'ShipmentObservationCapture' AS predecessor, to_jsonb(r) AS row FROM "ShipmentObservationCapture" r
UNION ALL
SELECT 'ShipmentIdentityLock' AS predecessor, to_jsonb(r) AS row FROM "ShipmentIdentityLock" r;
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS archive;
--> statement-breakpoint
CREATE TABLE archive."ShipmentPackageObservation" AS TABLE "ShipmentPackageObservation";
--> statement-breakpoint
CREATE TABLE archive."ShipmentSourcePackage" AS TABLE "ShipmentSourcePackage";
--> statement-breakpoint
CREATE TABLE archive."ShipmentObservation" AS TABLE "ShipmentObservation";
--> statement-breakpoint
CREATE TABLE archive."ShipmentObservationCapture" AS TABLE "ShipmentObservationCapture";
--> statement-breakpoint
CREATE TABLE archive."ShipmentIdentityLock" AS TABLE "ShipmentIdentityLock";
--> statement-breakpoint
DROP TABLE "ShipmentObservationCapture", "ShipmentObservation", "ShipmentSourcePackage", "ShipmentPackageObservation", "ShipmentIdentityLock";
--> statement-breakpoint
CREATE TABLE "ShipmentObservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"originalId" uuid,
	"receiptId" uuid GENERATED ALWAYS AS (coalesce("originalId", "id")) STORED NOT NULL,
	"shipmentId" uuid,
	"packageShipmentId" uuid,
	"sourceKey" text,
	"packageKey" text,
	"scopeKey" text,
	"actorUserId" text,
	"values" jsonb,
	"manual" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"sourceCaptureId" uuid,
	"sourcePackageId" uuid,
	"sourceEventKey" text,
	"occurrenceKey" text,
	"fingerprint" text,
	"memberReviewed" boolean DEFAULT false NOT NULL,
	"event" jsonb,
	"firstSeenAt" timestamp,
	"lastSeenAt" timestamp,
	"supersededById" uuid,
	"observationId" uuid,
	"captureId" uuid,
	"eventKind" text GENERATED ALWAYS AS ('event'::text) STORED,
	"packageKind" text GENERATED ALWAYS AS ('package'::text) STORED,
	CONSTRAINT "ShipmentObservation_kind_shape" CHECK (
        "kind" IN ('package', 'header', 'event', 'support')
        AND ("packageShipmentId" IS NOT NULL) = ("kind" = 'package')
        AND ("scopeKey" IS NOT NULL) = ("kind" = 'header')
        AND ("values" IS NOT NULL) = ("kind" = 'header')
        AND ("kind" = 'header' OR ("actorUserId" IS NULL AND NOT "manual"))
        AND ("sourceKey" IS NOT NULL) = ("kind" <> 'support')
        AND ("packageKey" IS NOT NULL) = ("kind" IN ('package', 'header'))
        AND ("shipmentId" IS NOT NULL) = ("kind" = 'event')
        AND ("sourceCaptureId" IS NOT NULL) = ("kind" = 'event')
        AND ("sourcePackageId" IS NOT NULL) = ("kind" = 'event')
        AND ("event" IS NOT NULL) = ("kind" = 'event')
        AND ("occurrenceKey" IS NOT NULL) = ("kind" = 'event')
        AND ("fingerprint" IS NOT NULL) = ("kind" = 'event')
        AND ("kind" = 'event' OR ("supersededById" IS NULL AND "sourceEventKey" IS NULL AND NOT "memberReviewed"))
        AND ("firstSeenAt" IS NOT NULL) = ("kind" IN ('event', 'support'))
        AND ("lastSeenAt" IS NOT NULL) = ("kind" IN ('event', 'support'))
        AND ("observationId" IS NOT NULL) = ("kind" = 'support')
        AND ("captureId" IS NOT NULL) = ("kind" = 'support')
      )
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentObservation_id_kind_key" ON "ShipmentObservation" ("id","kind");
--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentObservation_receipt_kind_key" ON "ShipmentObservation" ("receiptId","kind");
--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentObservation_package_key" ON "ShipmentObservation" ("sourceKey","packageKey") WHERE "kind" = 'package';
--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentObservation_support_key" ON "ShipmentObservation" ("observationId","captureId");
--> statement-breakpoint
CREATE INDEX "ShipmentObservation_package_shipment_idx" ON "ShipmentObservation" ("packageShipmentId") WHERE "packageShipmentId" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "ShipmentObservation_shipment_idx" ON "ShipmentObservation" ("shipmentId") WHERE "shipmentId" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "ShipmentObservation_source_fingerprint_idx" ON "ShipmentObservation" ("shipmentId","sourceKey","fingerprint") WHERE "kind" = 'event';
--> statement-breakpoint
CREATE INDEX "ShipmentObservation_scope_idx" ON "ShipmentObservation" ("scopeKey","createdAt") WHERE "kind" = 'header';
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id");
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_packageShipmentId_Shipment_id_fk" FOREIGN KEY ("packageShipmentId") REFERENCES "Shipment"("id");
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_sourceCaptureId_ShipmentSourceCapture_id_fk" FOREIGN KEY ("sourceCaptureId") REFERENCES "ShipmentSourceCapture"("id");
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_captureId_ShipmentSourceCapture_id_fk" FOREIGN KEY ("captureId") REFERENCES "ShipmentSourceCapture"("id");
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_package_fk" FOREIGN KEY ("sourcePackageId","packageKind") REFERENCES "ShipmentObservation"("receiptId","kind");
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_support_event_fk" FOREIGN KEY ("observationId","eventKind") REFERENCES "ShipmentObservation"("id","kind");
--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_successor_fk" FOREIGN KEY ("supersededById","eventKind") REFERENCES "ShipmentObservation"("receiptId","kind");
--> statement-breakpoint
-- The kernel reads header facts by UUID. Keep every header UUID, assign a
-- separate physical UUID only to colliding receipts, and keep their public IDs.
CREATE TEMP TABLE shipment_row_ids (
  kind text NOT NULL, receipt uuid NOT NULL, storage uuid UNIQUE,
  PRIMARY KEY (kind, receipt)
) ON COMMIT DROP;
--> statement-breakpoint
INSERT INTO shipment_row_ids (kind, receipt, storage)
SELECT kind, id, CASE WHEN row_number() OVER (PARTITION BY id ORDER BY (kind = 'header') DESC, kind) = 1 THEN id END
FROM (
  SELECT 'header' AS kind, id FROM archive."ShipmentPackageObservation"
UNION ALL
  SELECT 'package' AS kind, id FROM archive."ShipmentSourcePackage"
UNION ALL
  SELECT 'event' AS kind, id FROM archive."ShipmentObservation"
UNION ALL
  SELECT 'support' AS kind, id FROM archive."ShipmentObservationCapture"
) receipts;
--> statement-breakpoint
DO $assign$
DECLARE r record; candidate uuid; salt integer;
BEGIN
  FOR r IN SELECT kind, receipt FROM shipment_row_ids WHERE storage IS NULL ORDER BY kind, receipt LOOP
    salt := 0;
    LOOP
      candidate := overlay(overlay(md5(r.kind || ':' || r.receipt || ':' || salt)
        placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM shipment_row_ids WHERE storage = candidate);
      salt := salt + 1;
    END LOOP;
    UPDATE shipment_row_ids SET storage = candidate WHERE kind = r.kind AND receipt = r.receipt;
  END LOOP;
END $assign$;
--> statement-breakpoint
INSERT INTO "ShipmentObservation" (kind, id, "originalId", "scopeKey", "sourceKey", "packageKey", "actorUserId", "values", "manual", "createdAt")
SELECT m.kind, m.storage, CASE WHEN m.storage <> m.receipt THEN m.receipt END,
  r."scopeKey", r."sourceKey", r."packageKey", r."actorUserId", r."values", r."manual", r."createdAt"
FROM archive."ShipmentPackageObservation" r JOIN shipment_row_ids m ON m.kind = 'header' AND m.receipt = r.id;
--> statement-breakpoint
INSERT INTO "ShipmentObservation" (kind, id, "originalId", "packageShipmentId", "sourceKey", "packageKey")
SELECT m.kind, m.storage, CASE WHEN m.storage <> m.receipt THEN m.receipt END,
  r."shipmentId", r."sourceKey", r."packageKey"
FROM archive."ShipmentSourcePackage" r JOIN shipment_row_ids m ON m.kind = 'package' AND m.receipt = r.id;
--> statement-breakpoint
INSERT INTO "ShipmentObservation" (kind, id, "originalId", "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "sourceEventKey", "occurrenceKey", "fingerprint", "memberReviewed", "event", "firstSeenAt", "lastSeenAt", "supersededById")
SELECT m.kind, m.storage, CASE WHEN m.storage <> m.receipt THEN m.receipt END,
  r."shipmentId", r."sourceCaptureId", r."sourceKey", r."sourcePackageId", r."sourceEventKey", r."occurrenceKey", r."fingerprint", r."memberReviewed", r."event", r."firstSeenAt", r."lastSeenAt", r."supersededById"
FROM archive."ShipmentObservation" r JOIN shipment_row_ids m ON m.kind = 'event' AND m.receipt = r.id;
--> statement-breakpoint
INSERT INTO "ShipmentObservation" (kind, id, "originalId", "observationId", "captureId", "firstSeenAt", "lastSeenAt")
SELECT m.kind, m.storage, CASE WHEN m.storage <> m.receipt THEN m.receipt END,
  e.storage, r."captureId", r."firstSeenAt", r."lastSeenAt"
FROM archive."ShipmentObservationCapture" r JOIN shipment_row_ids m ON m.kind = 'support' AND m.receipt = r.id
JOIN shipment_row_ids e ON e.kind = 'event' AND e.receipt = r."observationId";
--> statement-breakpoint
INSERT INTO "KeyRev" (key, rev)
SELECT 'shipment-identity:' || key, revision FROM archive."ShipmentIdentityLock";
--> statement-breakpoint
CREATE TEMP VIEW shipment_after AS
SELECT 'Shipment' AS predecessor, to_jsonb(r) AS row FROM "Shipment" r
UNION ALL
SELECT 'ShipmentReadSnapshot' AS predecessor, to_jsonb(r) AS row FROM "ShipmentReadSnapshot" r
UNION ALL
SELECT 'ShipmentSourceCapture' AS predecessor, to_jsonb(r) AS row FROM "ShipmentSourceCapture" r
UNION ALL
SELECT 'ShipmentPackageObservation', to_jsonb(jsonb_populate_record(NULL::archive."ShipmentPackageObservation", to_jsonb(r) || jsonb_build_object('id', r."receiptId")))
FROM "ShipmentObservation" r WHERE r.kind = 'header'
UNION ALL
SELECT 'ShipmentSourcePackage', to_jsonb(jsonb_populate_record(NULL::archive."ShipmentSourcePackage", to_jsonb(r) || jsonb_build_object('id', r."receiptId", 'shipmentId', r."packageShipmentId")))
FROM "ShipmentObservation" r WHERE r.kind = 'package'
UNION ALL
SELECT 'ShipmentObservation', to_jsonb(jsonb_populate_record(NULL::archive."ShipmentObservation", to_jsonb(r) || jsonb_build_object('id', r."receiptId")))
FROM "ShipmentObservation" r WHERE r.kind = 'event'
UNION ALL
SELECT 'ShipmentObservationCapture', to_jsonb(jsonb_populate_record(NULL::archive."ShipmentObservationCapture", to_jsonb(r) || jsonb_build_object('id', r."receiptId", 'observationId', e."receiptId")))
FROM "ShipmentObservation" r
JOIN "ShipmentObservation" e ON e.id = r."observationId" WHERE r.kind = 'support'
UNION ALL
SELECT 'ShipmentIdentityLock', jsonb_build_object('key', substr(key, length('shipment-identity:') + 1), 'revision', rev)
FROM "KeyRev" WHERE starts_with(key, 'shipment-identity:');
--> statement-breakpoint
DO $verify$
BEGIN
  IF EXISTS (
    (TABLE shipment_before EXCEPT ALL TABLE shipment_after)
    UNION ALL
    (TABLE shipment_after EXCEPT ALL TABLE shipment_before)
  ) THEN RAISE EXCEPTION 'Shipment storage reshape changed retained rows'; END IF;
END $verify$;
--> statement-breakpoint
DROP VIEW shipment_after;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shipment_identity_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'ShipmentObservation' THEN
    IF OLD.kind IS DISTINCT FROM 'event' AND NEW.kind IS DISTINCT FROM 'event' THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0));
  -- Advisory locks alone cannot refresh REPEATABLE READ snapshots. Updating a
  -- shared row forces stale snapshots to abort instead of admitting duplicates.
  IF current_setting('cubby.shipment_identity_locked', true) IS DISTINCT FROM txid_current()::text THEN
    INSERT INTO "KeyRev" (key, rev) VALUES ('shipment-identity:tracking', 1)
      ON CONFLICT (key) DO UPDATE SET rev = "KeyRev".rev + 1;
    PERFORM set_config('cubby.shipment_identity_locked', txid_current()::text, true);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "ShipmentObservation_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "ShipmentObservation_tracking_period_unique" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();
