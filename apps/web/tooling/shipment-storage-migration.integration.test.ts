import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { readShipmentTimeline } from "~/server/domains/shipment/repo/timeline";
import { executeEntity } from "~/server/entity-kernel/execute";

import { migrateDatabase } from "./db-migrate";
import { createPostgresPool } from "./postgres-pool";
import { buildKernelContext, buildScenarioDatabase } from "./scenarios/context";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves Shipment pages, details, public receipts and literal support across the storage reshape", async () => {
  await withMigrationDatabase(async (client, url) => {
    const migrator = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(migrator, {
      through: "20261201170407_accepted_history",
    });
    await client.query(`
      BEGIN;
      CREATE FUNCTION pg_temp.receipt(label text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
        SELECT overlay(overlay(md5(label) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid
      $$;
      INSERT INTO "user" (id,name,email) VALUES ('synthetic','Synthetic member','member@example.test');
      INSERT INTO "Entity" (id,shortcode,kind)
      SELECT pg_temp.receipt(code), code, kind FROM (VALUES
        ('VEN-AAAA','vendor'), ('VEN-BBBB','vendor'), ('PUR-AAAA','purchase'),
        ('SHIP-AAAA','shipment'), ('SHIP-BBBB','shipment'), ('SHIP-CCCC','shipment'),
        ('SHIP-DDDD','shipment'), ('SHIP-EEEE','shipment')) seed(code,kind);
      INSERT INTO "Vendor" (id,shortcode,name) SELECT id,shortcode,'Synthetic ' || shortcode FROM "Entity" WHERE shortcode IN ('VEN-AAAA','VEN-BBBB');
      INSERT INTO "Purchase" (id,shortcode,"vendorId",date,"orderId")
        VALUES (pg_temp.receipt('PUR-AAAA'),'PUR-AAAA',pg_temp.receipt('VEN-AAAA'),'2026-01-01','SYN-22');
      -- Two packages on one order, a later use of the same tracking number, a rival
      -- carrier in the first period, and a retired source with an empty binding.
      INSERT INTO "Shipment" (id,shortcode,name,"orderId","purchaseId","purchaseAssociationReviewed","carrierId","trackingNumber",purpose,notes,"deletedAt")
      SELECT pg_temp.receipt(code),code,'Synthetic parcel ' || code,'SYN-22',
        CASE WHEN code IN ('SHIP-AAAA','SHIP-BBBB') THEN pg_temp.receipt('PUR-AAAA') END,
        code='SHIP-CCCC',pg_temp.receipt(carrier),tracking,'incoming','Synthetic note',
        CASE WHEN code='SHIP-EEEE' THEN now() END
      FROM (VALUES ('SHIP-AAAA','VEN-AAAA','SYN-REUSED'), ('SHIP-BBBB','VEN-AAAA','SYN-SECOND'),
        ('SHIP-CCCC','VEN-AAAA','SYN-REUSED'), ('SHIP-DDDD','VEN-BBBB','SYN-REUSED'),
        ('SHIP-EEEE','VEN-AAAA',NULL)) seed(code,carrier,tracking);
      INSERT INTO "ShipmentSourceCapture" (id,"sourceKey",checksum,"originalContent",source,"actorUserId")
      SELECT pg_temp.receipt(k),'synthetic-source',md5(k),jsonb_build_object('bodyText',E'Original ✓\\r\\n' || k),
        jsonb_build_object('kind','tracking_page','externalKey',k,'url','https://tracking.example/parcel',
          'capturedAt','2026-06-01T00:00:00Z','content',E'Original ✓\\r\\n' || k),'synthetic'
      FROM unnest(ARRAY['first','repeat','unbound']) k;
      INSERT INTO "ShipmentSourcePackage" (id,"shipmentId","sourceKey","packageKey")
        SELECT id,id,'synthetic-source',shortcode FROM "Shipment";
      INSERT INTO "ShipmentObservation" (id,"shipmentId","sourceCaptureId","sourceKey","sourcePackageId",
        "sourceEventKey","occurrenceKey",fingerprint,event,"firstSeenAt","lastSeenAt","memberReviewed")
      SELECT id,id,pg_temp.receipt('first'),'synthetic-source',id,NULL,'scan','synthetic-fingerprint',
        jsonb_build_object('kind','delivered','timeBasis','stated_event','sourceEventKey',NULL,
          'time',jsonb_build_object('kind','date','value',CASE WHEN shortcode='SHIP-CCCC' THEN '2026-06-01' ELSE '2026-01-01' END),
          'rawStatus','Synthetic delivery','location',NULL,'carrierId',NULL,'carrierName',NULL,'trackingNumber',"trackingNumber"),
        '2026-06-01','2026-06-02',true FROM "Shipment" WHERE "deletedAt" IS NULL;
      -- A corrected scan can restore the original event. Both superseded receipts survive.
      INSERT INTO "ShipmentObservation" (id,"shipmentId","sourceCaptureId","sourceKey","sourcePackageId",
        "occurrenceKey",fingerprint,event,"firstSeenAt","lastSeenAt","memberReviewed")
      SELECT pg_temp.receipt(revision), o."shipmentId", o."sourceCaptureId", o."sourceKey", o."sourcePackageId",
        o."occurrenceKey", CASE WHEN revision='restored' THEN o.fingerprint ELSE 'revised' END,
        CASE WHEN revision='restored' THEN o.event ELSE o.event || '{"timeBasis":"estimate"}' END,
        o."firstSeenAt"+interval '1 day',o."lastSeenAt"+interval '1 day',true
      FROM "ShipmentObservation" o CROSS JOIN unnest(ARRAY['revised','restored']) revision WHERE o.id=pg_temp.receipt('SHIP-AAAA');
      UPDATE "ShipmentObservation" SET "supersededById"=CASE WHEN id=pg_temp.receipt('revised') THEN pg_temp.receipt('restored') ELSE pg_temp.receipt('revised') END
        WHERE id IN (pg_temp.receipt('SHIP-AAAA'),pg_temp.receipt('revised'));
      INSERT INTO "ShipmentObservationCapture" (id,"observationId","captureId","firstSeenAt","lastSeenAt")
        SELECT CASE WHEN c.checksum=md5('first') THEN o.id ELSE gen_random_uuid() END,
          o.id,c.id,o."firstSeenAt",o."lastSeenAt" FROM "ShipmentObservation" o
          CROSS JOIN "ShipmentSourceCapture" c WHERE c.checksum<>md5('unbound');
      INSERT INTO "ShipmentPackageObservation" (id,"scopeKey","sourceKey","packageKey","actorUserId","values",manual)
        SELECT id,shortcode,'synthetic-source',shortcode,'synthetic',jsonb_build_object('name',name),true FROM "Shipment";
      INSERT INTO "FactKey" (key,"factKind","factId") SELECT 'shipment:' || shortcode,'shipment.package',id::text FROM "Shipment";
      INSERT INTO "EvidenceBinding" ("factKind","factId",basis,"eventKey","scopeKind","scopeKey")
        SELECT 'shipment.package',id::text,'baseline','synthetic','shipment',shortcode FROM "Shipment";
      INSERT INTO "Decision" (channel,subject,slot,field,kind,"actorKind","actorId")
        VALUES ('assignment','shipment:' || pg_temp.receipt('SHIP-CCCC'),'purchaseId','purchaseId','none','member','synthetic');
      INSERT INTO "ShipmentReadSnapshot" ("entityId","eventSummary","eventSummaryDecision","eventSummaryComputedAt")
        SELECT "shipmentId", jsonb_build_object('firstEventDate',event->'time'->>'value','lastEventDate',event->'time'->>'value',
          'eventCount',1,'eventSpanHours',NULL,'eventSpanLabel',NULL), '{"outcome":{"kind":"value"},"provenance":null}', now()
        FROM "ShipmentObservation" WHERE "supersededById" IS NULL;
      COMMIT;`);
    const pool = createPostgresPool({ connectionString: url });
    try {
      const db = buildScenarioDatabase(pool);
      const context = buildKernelContext(db, testUserId("synthetic"));
      const publicReads = async () => ({
        captures: (
          await client.query(`SELECT id,checksum,convert_to(source->>'content', 'UTF8') AS literal,
          convert_to("originalContent"->>'bodyText', 'UTF8') AS body FROM "ShipmentSourceCapture" ORDER BY id`)
        ).rows,
        decisions: (
          await client.query(
            `SELECT * FROM "Decision" WHERE "actorId"='synthetic' ORDER BY id`,
          )
        ).rows,
        pages: await Promise.all(
          [0, 1].map((pageIndex) =>
            executeEntity(context, {
              action: "list",
              entity: "shipment",
              filters: {},
              sort: [{ orderBy: "createdAt", direction: "asc" }],
              pagination: { pageIndex, pageSize: 2 },
            }),
          ),
        ),
        details: await Promise.all(
          ["SHIP-AAAA", "SHIP-BBBB", "SHIP-CCCC", "SHIP-DDDD"].map((id) =>
            executeEntity(context, {
              action: "get",
              entity: "shipment",
              id: parseShortcodeFor("shipment", id),
              missing: "error",
            }),
          ),
        ),
      });
      const candidates = () =>
        client
          .query(`SELECT id,first_day,last_day FROM shipment_identity_candidates(
        '[{"trackingNumber":"SYN-REUSED","carrier":null}]','2026-01-01','2026-01-01') ORDER BY id`)
          .then((r) => r.rows);
      const before = await publicReads();
      const owners = await candidates();
      expect(owners).toHaveLength(2);
      const oldLinks = (
        await client.query<{
          shortcode: string;
          observationId: string;
          sourcePackageId: string;
          sourceCaptureId: string;
          captureIds: string[];
          supersededByObservationId: string | null;
          event: ShipmentObservationInput;
        }>(`
        SELECT s.shortcode, o.id AS "observationId", o."sourcePackageId",o."sourceCaptureId",o.event,o."supersededById" AS "supersededByObservationId",
          array_agg(m."captureId" ORDER BY m."captureId") AS "captureIds"
        FROM "ShipmentObservation" o JOIN "Shipment" s ON s.id=o."shipmentId"
          JOIN "ShipmentObservationCapture" m ON m."observationId"=o.id GROUP BY s.shortcode,o.id ORDER BY s.shortcode`)
      ).rows;
      await migrateDatabase(migrator, {
        through: "20261201193710_shipment_observation_storage",
      });
      expect(await publicReads()).toEqual(before);
      expect(await candidates()).toEqual(owners);
      for (const { shortcode, event, captureIds, ...receipt } of oldLinks) {
        const timeline = await readShipmentTimeline(db, shortcode);
        const observation = timeline.observations.find(
          (row) => row.observationId === receipt.observationId,
        );
        expect(observation).toMatchObject({
          ...event,
          ...receipt,
          memberReviewed: true,
        });
        expect([...(observation?.captureIds ?? [])].sort()).toEqual(captureIds);
      }
      expect(
        (
          await client.query(
            `SELECT kind,count(*)::int AS n FROM "ShipmentObservation" GROUP BY kind ORDER BY kind`,
          )
        ).rows,
      ).toEqual([
        { kind: "event", n: 6 },
        { kind: "header", n: 5 },
        { kind: "package", n: 5 },
        { kind: "support", n: 12 },
      ]);
      expect(
        (
          await client.query(`SELECT count(*)::int AS n FROM "FactKey" f JOIN "ShipmentObservation" o ON f."factId"=o.id::text
        JOIN "EvidenceBinding" b USING ("factKind","factId") WHERE f."factKind"='shipment.package' AND o.kind='header'`)
        ).rows,
      ).toEqual([{ n: 5 }]);
      await expect(
        client.query(
          `UPDATE "ShipmentObservation" SET "observationId"=id WHERE kind='support'`,
        ),
      ).rejects.toMatchObject({
        constraint: "ShipmentObservation_support_event_fk",
      });
    } finally {
      await pool.end();
    }
  });
}, 120_000);
