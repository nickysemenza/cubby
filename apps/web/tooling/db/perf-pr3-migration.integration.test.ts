import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import {
  insertEntityIdentities,
  restoreEntityIdentities,
  tombstoneEntityIdentities,
} from "~/server/entity-kernel/repo/entity-identity-writer";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const DRIZZLE_DIR = resolve(import.meta.dirname, "../../drizzle");
const BASELINE_FOLDER = "20261216172925_0000_baseline";
const PR2_FOLDER = "20261217024033_perf_pr2_relational_projections";

it("migrates populated synthetic predecessor data into PR 3 projections and triggers", async () => {
  const prePr3Dir = mkdtempSync(join(tmpdir(), "cubby-pr3-predecessor-"));
  for (const folder of [BASELINE_FOLDER, PR2_FOLDER]) {
    cpSync(join(DRIZZLE_DIR, folder), join(prePr3Dir, folder), {
      recursive: true,
    });
  }

  try {
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });

      // 1. Apply migrations through PR 2 only.
      await migrateDatabase(db, { migrationsFolder: prePr3Dir });

      // 2. Seed synthetic pre-PR3 rows across Entity, Health, Shipment, Purchase, Vendor, Ingredient, Product.
      const partyId = "11111111-1111-4111-8111-111111111111";
      const vendorId = "22222222-2222-4222-8222-222222222222";
      const carrierId = "22222222-2222-4222-8222-222222222223";
      const purchaseId = "33333333-3333-4333-8333-333333333333";
      const shipmentId = "44444444-4444-4444-8444-444444444444";
      const ingredientId = "55555555-5555-4555-8555-555555555555";
      const productId = "66666666-6666-4666-8666-666666666666";
      const deletedProductId = "66666666-6666-4666-8666-666666666667";

      await client.query(`
        SELECT set_config('cubby.derived_capture', 'off', true);

        INSERT INTO "Entity" (id, kind, shortcode, "deletedAt") VALUES
          ('${partyId}', 'ledgerParty', 'LPY-SYN3', NULL),
          ('${vendorId}', 'vendor', 'VEN-SYN3', NULL),
          ('${carrierId}', 'vendor', 'VEN-SYN4', NULL),
          ('${purchaseId}', 'purchase', 'PUR-SYN3', NULL),
          ('${shipmentId}', 'shipment', 'SHIP-SYN3', NULL),
          ('${ingredientId}', 'ingredient', 'ING-SYN3', NULL),
          ('${productId}', 'product', 'PRD-SYN3', NULL),
          ('${deletedProductId}', 'product', 'PRD-SYN4', now());

        INSERT INTO "LedgerParty" (id, shortcode, name, kind)
        VALUES ('${partyId}', 'LPY-SYN3', 'Synthetic Member', 'member');

        INSERT INTO "Vendor" (id, shortcode, name)
        VALUES
          ('${vendorId}', 'VEN-SYN3', 'Synthetic Seller'),
          ('${carrierId}', 'VEN-SYN4', 'Synthetic Carrier');

        INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
        VALUES ('${purchaseId}', 'PUR-SYN3', '${vendorId}', '2026-06-01');

        INSERT INTO "Shipment" (
          id, shortcode, name, "purchaseId", "carrierId", "trackingNumber",
          "extraTrackingNumbers", purpose
        ) VALUES (
          '${shipmentId}', 'SHIP-SYN3', 'Synthetic Parcel', '${purchaseId}', '${carrierId}',
          '1Z999AA10123456784',
          '[{"trackingNumber":"9400111899223344556677","carrierId":"VEN-SYN4","carrierName":"Synthetic Carrier"}]'::jsonb,
          'incoming'
        );

        INSERT INTO "user" (id, name, email, email_verified)
        VALUES ('synthetic-user', 'Synthetic User', 'synthetic@example.com', true);

        INSERT INTO "ShipmentSourceCapture" (id, "sourceKey", source, checksum, "actorUserId")
        VALUES (
          '88888888-8888-4888-8888-888888888888',
          'synthetic:capture:1',
          '{"kind":"tracking_page","url":"https://example.com/track","capturedAt":"2026-06-02T12:00:00Z"}'::jsonb,
          'syn-cap-chk-1',
          'synthetic-user'
        );

        INSERT INTO "ShipmentSourcePackage" (id, "sourceKey", "packageKey", "shipmentId")
        VALUES (
          '88888888-8888-4888-8888-888888888889',
          'synthetic:capture:1',
          'pkg-1',
          '${shipmentId}'
        );

        INSERT INTO "ShipmentObservation" (
          "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt"
        ) VALUES (
          '${shipmentId}',
          '88888888-8888-4888-8888-888888888888',
          'synthetic:capture:1',
          '88888888-8888-4888-8888-888888888889',
          'occ-1',
          'fp-syn-1',
          '{"status":"in_transit","time":{"kind":"date","value":"2026-06-02"},"timeBasis":"carrier_event"}'::jsonb,
          now(),
          now()
        );

        INSERT INTO "Ingredient" (id, shortcode, name)
        VALUES ('${ingredientId}', 'ING-SYN3', 'Synthetic Flour');

        INSERT INTO "Product" (id, shortcode, name, "ingredientId")
        VALUES ('${productId}', 'PRD-SYN3', 'Synthetic Flour Bag', '${ingredientId}');

        INSERT INTO "HealthStream" ("memberId", type)
        VALUES ('${partyId}', 'HKQuantityTypeIdentifierBodyMass');

        INSERT INTO "HealthReading" ("streamId", uuid, start, "end", value)
        SELECT id, '77777777-7777-4777-8777-777777777777', '2026-06-01 08:00:00', '2026-06-01 08:00:00', 165.4
        FROM "HealthStream" WHERE "memberId" = '${partyId}' AND type = 'HKQuantityTypeIdentifierBodyMass';
      `);

      // 3. Apply PR 3 migration on top of populated predecessor data.
      await migrateDatabase(db, { migrationsFolder: DRIZZLE_DIR });

      // 4. Verify btree_gist extension and new indexes exist.
      const extRes = await client.query(
        `SELECT extname FROM pg_extension WHERE extname = 'btree_gist'`,
      );
      expect(extRes.rows).toHaveLength(1);

      const idxRes = await client.query(
        `SELECT indexname FROM pg_indexes WHERE indexname IN (
          'HealthReading_stream_range_gist_idx',
          'EmailClassificationObservation_decision_created_idx',
          'Shipment_unlinked_unreviewed_idx',
          'Shipment_resolvedSellerVendor_idx',
          'ShipmentTrackingKey_trackingKey_shipment_idx',
          'SearchDocument_embedding_pending_idx'
        ) ORDER BY indexname`,
      );
      expect(idxRes.rows.map((r) => r.indexname)).toEqual([
        "EmailClassificationObservation_decision_created_idx",
        "HealthReading_stream_range_gist_idx",
        "SearchDocument_embedding_pending_idx",
        "ShipmentTrackingKey_trackingKey_shipment_idx",
        "Shipment_resolvedSellerVendor_idx",
        "Shipment_unlinked_unreviewed_idx",
      ]);

      // 5. Verify EntityKindCount backfill matches live Entity counts exactly (excluding soft-deleted rows),
      // legacy Entity_kind_count_* triggers/functions are retired, and app-owned EntityKindCountDelta
      // maintenance stays exact across insert / soft-delete / restore.
      const retiredTriggers = await client.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger
         WHERE tgrelid = '"Entity"'::regclass AND NOT tgisinternal
           AND tgname LIKE 'Entity_kind_count_%'`,
      );
      expect(retiredTriggers.rows).toHaveLength(0);
      const retiredFunctions = await client.query<{ proname: string }>(
        `SELECT proname FROM pg_proc
         WHERE proname LIKE 'entity_kind_count_on_%'`,
      );
      expect(retiredFunctions.rows).toHaveLength(0);

      const readEffectiveProductCount = async () => {
        const res = await client.query<{ liveCount: number }>(`
          SELECT GREATEST(0, (
            coalesce((SELECT "liveCount" FROM "EntityKindCount" WHERE kind = 'product'), 0)
            + coalesce((SELECT sum(delta)::int FROM "EntityKindCountDelta" WHERE kind = 'product'), 0)
          ))::int AS "liveCount"
        `);
        return res.rows[0]?.liveCount;
      };
      const countsRes = await client.query<{ kind: string; liveCount: number }>(
        `SELECT kind, "liveCount" FROM "EntityKindCount" ORDER BY kind`,
      );
      const expectedCountsRes = await client.query<{
        kind: string;
        liveCount: number;
      }>(
        `SELECT kind, count(*)::int AS "liveCount" FROM "Entity" WHERE "deletedAt" IS NULL GROUP BY kind ORDER BY kind`,
      );
      expect(countsRes.rows).toEqual(expectedCountsRes.rows);
      expect(countsRes.rows.find((r) => r.kind === "product")?.liveCount).toBe(
        1,
      );

      const extraProductId = "66666666-6666-4666-8666-666666666668";
      await insertEntityIdentities(db, [
        { id: extraProductId, kind: "product", shortcode: "PRD-SYN5" },
      ]);
      expect(await readEffectiveProductCount()).toBe(2);

      await tombstoneEntityIdentities(db, [extraProductId], new Date(), {
        pruneSnapshots: false,
      });
      expect(await readEffectiveProductCount()).toBe(1);

      await restoreEntityIdentities(db, [extraProductId]);
      expect(await readEffectiveProductCount()).toBe(2);

      await tombstoneEntityIdentities(db, [extraProductId], new Date(), {
        pruneSnapshots: false,
      });
      expect(await readEffectiveProductCount()).toBe(1);

      // Verify inverted HealthReading intervals do not break HealthReading_stream_range_gist_idx.
      await client.query(`
        INSERT INTO "HealthReading" ("streamId", uuid, start, "end", value)
        SELECT id, '77777777-7777-4777-8777-777777777778', '2026-06-02 09:00:00', '2026-06-02 08:00:00', 165.0
        FROM "HealthStream" WHERE "memberId" = '${partyId}' AND type = 'HKQuantityTypeIdentifierBodyMass'
      `);

      // 6. Verify ShipmentTrackingKey backfill + Shipment.resolvedSellerVendorId backfill.
      const trackingKeys = await client.query<{ trackingKey: string }>(
        `SELECT "trackingKey" FROM "ShipmentTrackingKey" WHERE "shipmentId" = '${shipmentId}' ORDER BY "trackingKey"`,
      );
      expect(trackingKeys.rows.map((r) => r.trackingKey)).toEqual([
        "1Z999AA10123456784",
        "9400111899223344556677",
      ]);

      const sellerRes = await client.query<{
        resolvedSellerVendorId: string | null;
      }>(
        `SELECT "resolvedSellerVendorId" FROM "Shipment" WHERE id = '${shipmentId}'`,
      );
      expect(sellerRes.rows[0]?.resolvedSellerVendorId).toBe(vendorId);

      // 7. Verify HealthStream.daysRolledUp defaults false and reading is preserved.
      const streamRes = await client.query<{ daysRolledUp: boolean }>(
        `SELECT "daysRolledUp" FROM "HealthStream" WHERE "memberId" = '${partyId}'`,
      );
      expect(streamRes.rows[0]?.daysRolledUp).toBe(false);
      const readingRes = await client.query<{ value: number }>(
        `SELECT value FROM "HealthReading" WHERE uuid = '77777777-7777-4777-8777-777777777777'`,
      );
      expect(readingRes.rows[0]?.value).toBeCloseTo(165.4, 3);

      // 8. Verify PR 3 initial sweep markers were seeded in DerivedDirtyTarget.
      const sweepsRes = await client.query<{ compute: string }>(
        `SELECT compute FROM "DerivedDirtyTarget"
         WHERE compute IN (
           'sweep:shipment.seller',
           'sweep:ingredient.readSnapshot',
           'sweep:vendor.readSnapshot',
           'sweep:product.listFacts'
         )
         ORDER BY compute`,
      );
      expect(sweepsRes.rows.map((r) => r.compute)).toEqual([
        "sweep:ingredient.readSnapshot",
        "sweep:product.listFacts",
        "sweep:shipment.seller",
        "sweep:vendor.readSnapshot",
      ]);
    });
  } finally {
    rmSync(prePr3Dir, { recursive: true, force: true });
  }
});
