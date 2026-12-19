import { setTimeout as delay } from "node:timers/promises";

import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  RecordShipmentEvidenceInput,
  ShipmentEvidence,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { MoneyLockUpgradeError, withMoneyScope } from "~/server/db/money-lock";
import {
  email,
  ledgerParty,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentTrackingKey,
  vendor,
} from "~/server/db/schema";
import { findPgError } from "~/server/errors/db-errors";

import { recordShipmentEvidence } from "./evidence";
import {
  lockShipmentWrites,
  ShipmentLockSetChangedError,
} from "./evidence-intake";
import {
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
  shipmentTrackingRefsSql,
} from "./shipment-identity-sql";
import {
  insertShipmentObservationWithIdentity,
  insertShipmentWithIdentity,
  restoreShipmentsWithIdentity,
  softDeleteShipmentsWithIdentity,
  syncShipmentTrackingKeys,
  updateShipmentObservationRowWithIdentity,
  updateShipmentRowWithIdentity,
} from "./shipment-identity-writer";

async function withRawPg<T>(
  databaseUrl: string,
  fn: (client: Client, pid: number) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const pidRes = await client.query<{ pid: number }>(
      `SELECT pg_backend_pid()::int AS pid`,
    );
    return await fn(client, pidRes.rows[0]!.pid);
  } finally {
    await client.end().catch(() => {});
  }
}

async function waitForBlocked(
  observer: Client,
  blockerPid: number,
  waiterPid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await observer.query<{ waiting: boolean }>(
      `SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waiting`,
      [blockerPid, waiterPid],
    );
    if (res.rows[0]?.waiting) return;
    await delay(20);
  }
  throw new Error(
    `Timed out waiting for pid ${waiterPid} to block behind ${blockerPid}`,
  );
}

const makePacket = (
  trackingNumber: string,
  overrides: Partial<ShipmentEvidence> = {},
): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: trackingNumber,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Carrier Alpha",
  trackingNumber,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: [
    {
      sourceEventKey: "scan-1",
      kind: "carrier_possession",
      timeBasis: "stated_event",
      time: { kind: "date", value: "2026-02-01" },
      rawStatus: "Synthetic scan",
      location: null,
      carrierId: null,
      carrierName: "Synthetic Carrier Alpha",
      trackingNumber,
    },
  ],
  ...overrides,
});

const makeCapture = (
  key: string,
  shipments: ShipmentEvidence[],
): RecordShipmentEvidenceInput => ({
  source: {
    kind: "tracking_page",
    url: `https://carrier.example/track/${key}`,
    externalKey: key,
    capturedAt: "2026-02-05T12:00:00Z",
    content: `Synthetic tracking page ${key}`,
  },
  purchaseId: null,
  shipments,
});

describe("Wave 2 shipment identity correctness and lock ordering (#5255)", () => {
  const ctx = withTestDb();

  it("preserves multi-carrier evidence regardless of UUID order, matches pre-#5255 oracle, and stays live on date/merge updates", async () => {
    const q = getDb(ctx.db);

    // Fixed UUID order: A < B < C, plus D that merges into A.
    const carrierAId = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-0000000000a1",
    );
    const carrierBId = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-0000000000b2",
    );
    const carrierCId = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-0000000000c3",
    );
    const carrierDId = parseEntityId(
      "vendor",
      "00000000-0000-4000-8000-0000000000d4",
    );
    const vendorKind = "vendor";
    const partyKind = "ledgerParty";
    const emailKind = "email";
    for (const [id, shortcode, name] of [
      [carrierAId, "VEN-W2AA", "Carrier Alpha"],
      [carrierBId, "VEN-W2BB", "Carrier Beta"],
      [carrierCId, "VEN-W2CC", "Carrier Gamma"],
      [carrierDId, "VEN-W2DD", "Carrier Delta"],
    ] as const) {
      await q.execute(
        sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${id}::uuid, ${vendorKind}, ${shortcode}) ON CONFLICT DO NOTHING`,
      );
      await q
        .insert(vendor)
        .values({ id, shortcode, name })
        .onConflictDoNothing();
    }

    // Create an Email + SourceCapture to also verify live Email.receivedAt fallback window.
    const partyId = parseEntityId(
      "ledgerParty",
      "00000000-0000-4000-8000-0000000000e1",
    );
    await q.execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${partyId}::uuid, ${partyKind}, 'LPY-W2EE')`,
    );
    await q.insert(ledgerParty).values({
      id: partyId,
      shortcode: "LPY-W2EE",
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });

    const emailId = parseEntityId(
      "email",
      "00000000-0000-4000-8000-0000000000e2",
    );
    await q.execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${emailId}::uuid, ${emailKind}, 'EML-W2EF')`,
    );
    await q.insert(email).values({
      id: emailId,
      shortcode: "EML-W2EF",
      ledgerPartyId: partyId,
      mailboxId: "wave2-mailbox",
      checksum: "wave2-email-checksum",
      messageId: "<wave2-email@example.test>",
      subject: "Synthetic notice",
      sender: "carrier@example.test",
      receivedAt: new Date("2026-02-01T18:00:00Z"),
      status: "unsettled",
    });

    const [emailCapture] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: `email:${emailId}`,
        checksum: "wave2-email-checksum",
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", "EML-W2EF"),
          checksum: "wave2-email-checksum",
        },
        emailId,
        actorUserId: ctx.actor.userId,
      })
      .returning();
    if (!emailCapture) throw new Error("Expected capture");

    const [plainCapture] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "tracking_page:wave2-test",
        checksum: "wave2-plain-checksum",
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/wave2",
          externalKey: "wave2-plain",
          capturedAt: "2026-02-01T12:00:00Z",
          content: "synthetic",
        },
        actorUserId: ctx.actor.userId,
      })
      .returning();
    if (!plainCapture) throw new Error("Expected plain capture");

    // Shipment 1: primary A (smaller UUID), extra B (larger UUID) on SAME USPS tracking number.
    const uspsCore = "9400111899223344556677";
    const uspsWithZip = `42094107${uspsCore}`;
    const ship1Id = parseEntityId(
      "shipment",
      "10000000-0000-4000-8000-000000000001",
    );
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const tq = getDb(txDb);
      await insertShipmentWithIdentity(txDb, {
        id: ship1Id,
        shortcode: "SHIP-W2SA",
        name: "Synthetic dual-carrier A+B",
        carrierId: carrierAId,
        trackingNumber: uspsWithZip,
        extraTrackingNumbers: [
          {
            carrierId: parseShortcodeFor("vendor", "VEN-W2BB"),
            carrierName: "Carrier Beta",
            trackingNumber: uspsCore,
          },
        ],
        purpose: "incoming",
      });
      const [pkg1] = await tq
        .insert(shipmentSourcePackage)
        .values({
          shipmentId: ship1Id,
          sourceKey: plainCapture.sourceKey,
          packageKey: "pkg-w2-s1",
        })
        .returning();
      await insertShipmentObservationWithIdentity(txDb, {
        shipmentId: ship1Id,
        sourceCaptureId: plainCapture.id,
        sourceKey: plainCapture.sourceKey,
        sourcePackageId: pkg1!.id,
        occurrenceKey: "occ-w2-s1",
        fingerprint: "fp-w2-s1",
        event: {
          sourceEventKey: "ev-1",
          kind: "carrier_possession",
          timeBasis: "stated_event",
          // 2026-02-02T07:59:59Z is 2026-02-01 23:59:59 America/Los_Angeles (cross-midnight check).
          time: { kind: "instant", value: "2026-02-02T07:59:59Z" },
          rawStatus: "Scan",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: uspsCore,
        },
        firstSeenAt: new Date("2026-02-02T08:00:00Z"),
        lastSeenAt: new Date("2026-02-02T08:00:00Z"),
      });
    });

    // Shipment 2: reversed UUID order — primary B (larger UUID), extra A (smaller UUID).
    const ship2Id = parseEntityId(
      "shipment",
      "10000000-0000-4000-8000-000000000002",
    );
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const tq = getDb(txDb);
      await insertShipmentWithIdentity(txDb, {
        id: ship2Id,
        shortcode: "SHIP-W2SB",
        name: "Synthetic dual-carrier B+A",
        carrierId: carrierBId,
        trackingNumber: "rev-track-001",
        extraTrackingNumbers: [
          {
            carrierId: parseShortcodeFor("vendor", "VEN-W2AA"),
            carrierName: "Carrier Alpha",
            trackingNumber: " REV-TRACK-001 ",
          },
        ],
        purpose: "incoming",
      });
      const [pkg2] = await tq
        .insert(shipmentSourcePackage)
        .values({
          shipmentId: ship2Id,
          sourceKey: plainCapture.sourceKey,
          packageKey: "pkg-w2-s2",
        })
        .returning();
      await insertShipmentObservationWithIdentity(txDb, {
        shipmentId: ship2Id,
        sourceCaptureId: plainCapture.id,
        sourceKey: plainCapture.sourceKey,
        sourcePackageId: pkg2!.id,
        occurrenceKey: "occ-w2-s2",
        fingerprint: "fp-w2-s2",
        event: {
          sourceEventKey: "ev-2",
          kind: "carrier_possession",
          timeBasis: "stated_event",
          time: { kind: "date", value: "2026-02-01" },
          rawStatus: "Scan",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: "REV-TRACK-001",
        },
        firstSeenAt: new Date("2026-02-02T08:00:00Z"),
        lastSeenAt: new Date("2026-02-02T08:00:00Z"),
      });
    });

    // Shipment 3: estimate-only observation relying on Email.receivedAt fallback date.
    const ship3Id = parseEntityId(
      "shipment",
      "10000000-0000-4000-8000-000000000003",
    );
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const tq = getDb(txDb);
      await insertShipmentWithIdentity(txDb, {
        id: ship3Id,
        shortcode: "SHIP-W2SC",
        name: "Synthetic email-fallback shipment",
        carrierId: carrierDId,
        trackingNumber: "FALLBACK-DATE-99",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const [pkg3] = await tq
        .insert(shipmentSourcePackage)
        .values({
          shipmentId: ship3Id,
          sourceKey: emailCapture.sourceKey,
          packageKey: "pkg-w2-s3",
        })
        .returning();
      await insertShipmentObservationWithIdentity(txDb, {
        shipmentId: ship3Id,
        sourceCaptureId: emailCapture.id,
        sourceKey: emailCapture.sourceKey,
        sourcePackageId: pkg3!.id,
        occurrenceKey: "occ-w2-s3",
        fingerprint: "fp-w2-s3",
        event: {
          sourceEventKey: "ev-3",
          kind: "out_for_delivery",
          timeBasis: "estimate",
          time: { kind: "date", value: "2026-02-10" },
          rawStatus: "Estimated",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: "FALLBACK-DATE-99",
        },
        firstSeenAt: new Date("2026-02-02T08:00:00Z"),
        lastSeenAt: new Date("2026-02-02T08:00:00Z"),
      });
    });

    // Helper comparing live ShipmentTrackingKey-narrowed shipmentIdentityCandidatesSql
    // against the exact pre-#5255 full-scan oracle SQL.
    const assertParity = async (
      refs: { trackingNumber: string; carrier: string | null }[],
      first: string | null,
      last: string | null,
    ) => {
      const refsJson = JSON.stringify(refs);
      const actual = await q.execute(
        sql`SELECT id, shortcode, purchase_id, first_day::text, last_day::text, carrier_conflict
              FROM ${shipmentIdentityCandidatesSql(
                sql`${refsJson}::jsonb`,
                sql`${first}::date`,
                sql`${last}::date`,
              )} c
              ORDER BY id`,
        "objects",
      );
      const oracle = await q.execute(
        sql`SELECT s.id, s.shortcode, s."purchaseId" AS purchase_id,
                w.first_day::text, w.last_day::text,
                bool_or(a->>'carrier' IS NOT NULL AND b->>'carrier' IS NOT NULL AND a->>'carrier' <> b->>'carrier')
                  AND NOT coalesce(bool_or(a->>'carrier' = b->>'carrier'), false) AS carrier_conflict
              FROM "Shipment" s
              CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`s.id`)} w
              CROSS JOIN LATERAL jsonb_array_elements(${shipmentTrackingRefsSql(sql`s.id`)}) a
              CROSS JOIN jsonb_array_elements(${refsJson}::jsonb) b
              WHERE s."deletedAt" IS NULL
                AND a->>'trackingNumber' = ${shipmentTrackingKeySql(sql`b->>'trackingNumber'`)}
                AND (${first}::date IS NULL OR w.first_day IS NULL OR
                  (${first}::date <= w.last_day + 60 AND w.first_day <= ${last}::date + 60))
              GROUP BY s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day
              ORDER BY s.id`,
        "objects",
      );
      expect(actual).toEqual(oracle);
      return actual as Array<{
        id: string;
        shortcode: string;
        carrier_conflict: boolean;
        first_day: string | null;
        last_day: string | null;
      }>;
    };

    // 1. Query A+B shipment as A, B, C, null, duplicate refs, and USPS routing prefix vs core.
    const hitA = await assertParity(
      [{ trackingNumber: uspsCore, carrier: carrierAId }],
      "2026-02-01",
      "2026-02-01",
    );
    expect(hitA).toHaveLength(1);
    expect(hitA[0]?.id).toBe(ship1Id);
    expect(hitA[0]?.carrier_conflict).toBe(false);
    expect(hitA[0]?.first_day).toBe("2026-02-01");

    const hitB = await assertParity(
      [{ trackingNumber: ` ${uspsWithZip} `, carrier: carrierBId }],
      "2026-02-01",
      "2026-02-01",
    );
    expect(hitB).toHaveLength(1);
    expect(hitB[0]?.carrier_conflict).toBe(false);

    const hitC = await assertParity(
      [{ trackingNumber: uspsCore, carrier: carrierCId }],
      "2026-02-01",
      "2026-02-01",
    );
    expect(hitC).toHaveLength(1);
    expect(hitC[0]?.carrier_conflict).toBe(true);

    const hitUnknown = await assertParity(
      [{ trackingNumber: uspsCore, carrier: null }],
      null,
      null,
    );
    expect(hitUnknown).toHaveLength(1);
    expect(hitUnknown[0]?.carrier_conflict).toBe(false);

    // 2. Reversed UUID order (primary B, extra A): querying A or B both match without conflict.
    const revA = await assertParity(
      [{ trackingNumber: "rev-track-001", carrier: carrierAId }],
      "2026-02-01",
      "2026-02-01",
    );
    expect(revA).toHaveLength(1);
    expect(revA[0]?.carrier_conflict).toBe(false);

    const revB = await assertParity(
      [{ trackingNumber: "REV-TRACK-001", carrier: carrierBId }],
      "2026-02-01",
      "2026-02-01",
    );
    expect(revB).toHaveLength(1);
    expect(revB[0]?.carrier_conflict).toBe(false);

    // 3. Date boundary: 2026-02-01 + 60 days = 2026-04-02 (matches), 2026-04-03 (61 days, disjoint).
    const at60 = await assertParity(
      [{ trackingNumber: uspsCore, carrier: carrierAId }],
      "2026-04-02",
      "2026-04-02",
    );
    expect(at60).toHaveLength(1);
    const at61 = await assertParity(
      [{ trackingNumber: uspsCore, carrier: carrierAId }],
      "2026-04-03",
      "2026-04-03",
    );
    expect(at61).toHaveLength(0);

    // 4. Live Email.receivedAt mutation immediately updates candidate date window (zero staleness).
    await withRawPg(ctx.databaseUrl, (client) =>
      client.query(
        `UPDATE "Email" SET "receivedAt" = '2026-06-15T18:00:00Z' WHERE id = $1::uuid`,
        [emailId],
      ),
    );
    const oldDateMiss = await assertParity(
      [{ trackingNumber: "FALLBACK-DATE-99", carrier: carrierDId }],
      "2026-02-01",
      "2026-02-01",
    );
    expect(oldDateMiss).toHaveLength(0);
    const newDateHit = await assertParity(
      [{ trackingNumber: "FALLBACK-DATE-99", carrier: carrierDId }],
      "2026-06-15",
      "2026-06-15",
    );
    expect(newDateHit).toHaveLength(1);
    expect(newDateHit[0]?.first_day).toBe("2026-06-15");

    // 5. Vendor merge D -> A immediately resolves canonical carrier in shipment_identity_candidates.
    await mergeVendors(
      ctx.db,
      {
        keepId: parseShortcodeFor("vendor", "VEN-W2AA"),
        mergeIds: [parseShortcodeFor("vendor", "VEN-W2DD")],
      },
      ctx.actor,
    );
    const mergedHit = await assertParity(
      [{ trackingNumber: "FALLBACK-DATE-99", carrier: carrierAId }],
      "2026-06-15",
      "2026-06-15",
    );
    expect(mergedHit).toHaveLength(1);
    expect(mergedHit[0]?.carrier_conflict).toBe(false);

    // 6. Deferred app-owned identity validation rejects a duplicate overlapping Shipment on carrier A
    //    when existing Shipment 1 holds A+B (the exact #5255 baseline repro that used to escape!).
    await expect(
      withTransactionDatabase(ctx.db, async (txDb) => {
        const tq = getDb(txDb);
        const dupId = parseEntityId(
          "shipment",
          "10000000-0000-4000-8000-000000000099",
        );
        await insertShipmentWithIdentity(txDb, {
          id: dupId,
          shortcode: "SHIP-W2DP",
          name: "Duplicate on smaller carrier A",
          carrierId: carrierAId,
          trackingNumber: uspsCore,
          extraTrackingNumbers: [],
          purpose: "incoming",
        });
        const [pkgDup] = await tq
          .insert(shipmentSourcePackage)
          .values({
            shipmentId: dupId,
            sourceKey: plainCapture.sourceKey,
            packageKey: "pkg-w2-dup",
          })
          .returning();
        await insertShipmentObservationWithIdentity(txDb, {
          shipmentId: dupId,
          sourceCaptureId: plainCapture.id,
          sourceKey: plainCapture.sourceKey,
          sourcePackageId: pkgDup!.id,
          occurrenceKey: "occ-w2-dup",
          fingerprint: "fp-w2-dup",
          event: {
            sourceEventKey: "ev-dup",
            kind: "carrier_possession",
            timeBasis: "stated_event",
            time: { kind: "date", value: "2026-02-01" },
            rawStatus: "Scan",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: uspsCore,
          },
          firstSeenAt: new Date("2026-02-02T08:00:00Z"),
          lastSeenAt: new Date("2026-02-02T08:00:00Z"),
        });
      }),
    ).rejects.toMatchObject({
      cause: {
        code: "23505",
        constraint: "Shipment_tracking_period_unique",
      },
    });

    // 7. Full recordShipmentEvidence intake on carrier A reuses existing A+B shipment instead of duplicating.
    const intakeResult = await recordShipmentEvidence(
      ctx.db,
      makeCapture("reuse-ab", [
        makePacket(uspsCore, {
          carrierId: parseShortcodeFor("vendor", "VEN-W2AA"),
          carrierName: "Carrier Alpha",
        }),
      ]),
      ctx.actor,
    );
    expect(intakeResult.shipmentIds).toEqual(["SHIP-W2SA"]);

    // 8. Soft-delete removes ShipmentTrackingKey rows; restore re-indexes them.
    await softDeleteShipmentsWithIdentity(
      ctx.db,
      [ship2Id],
      new Date("2026-03-01T00:00:00Z"),
    );
    const deletedKeys = await q
      .select()
      .from(shipmentTrackingKey)
      .where(eq(shipmentTrackingKey.shipmentId, ship2Id));
    expect(deletedKeys).toHaveLength(0);

    await restoreShipmentsWithIdentity(ctx.db, [ship2Id]);
    const restoredKeys = await q
      .select()
      .from(shipmentTrackingKey)
      .where(eq(shipmentTrackingKey.shipmentId, ship2Id));
    expect(restoredKeys.map((r) => r.trackingKey)).toEqual(["REV-TRACK-001"]);
  });

  it("uses ShipmentTrackingKey btree index for candidate narrowing on a synthetic 1,000-shipment population", async () => {
    const q = getDb(ctx.db);
    const [cap] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "tracking_page:explain-pop",
        checksum: "explain-pop-checksum",
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/explain",
          externalKey: "explain-pop",
          capturedAt: "2026-02-01T12:00:00Z",
          content: "synthetic",
        },
        actorUserId: ctx.actor.userId,
      })
      .returning();
    if (!cap) throw new Error("Expected capture");

    const shipmentKind = entitySchema.enum.shipment;
    const incomingPurpose = shipmentPurpose.enum.incoming;
    await withTransaction(ctx.db, async (tx) => {
      const inserted = await tx.execute<{ id: string }>(sql`
        WITH nums AS MATERIALIZED (
          SELECT g, gen_random_uuid() AS id, gen_random_uuid() AS pkg_id, 'SHIP-P' || lpad(g::text, 5, '0') AS sc
          FROM generate_series(1, 1000) AS g
        ),
        ins_e AS (
          INSERT INTO "Entity" (id, kind, shortcode)
          SELECT id, ${shipmentKind}, sc FROM nums
        ),
        ins_s AS (
          INSERT INTO "Shipment" (id, shortcode, name, "trackingNumber", "extraTrackingNumbers", purpose)
          SELECT id, sc, 'Synthetic ' || g, 'SYNTRK' || lpad(g::text, 10, '0'), '[]'::jsonb, ${incomingPurpose}
          FROM nums
        ),
        ins_p AS (
          INSERT INTO "ShipmentSourcePackage" (id, "shipmentId", "sourceKey", "packageKey")
          SELECT pkg_id, id, 'tracking_page:explain-pop', 'pkg-' || g FROM nums
        ),
        ins_o AS (
          INSERT INTO "ShipmentObservation" ("shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt")
          SELECT id, ${cap.id}::uuid, 'tracking_page:explain-pop', pkg_id, 'occ-' || g, 'fp-' || g,
                 '{"time":{"kind":"date","value":"2026-02-01"}}'::jsonb, now(), now()
          FROM nums
        )
        SELECT id::text AS id FROM nums
      `);
      await syncShipmentTrackingKeys(
        tx,
        inserted.rows.map((r) => r.id),
      );
    });
    await q.execute(sql`ANALYZE "Shipment", "ShipmentTrackingKey"`);

    const probeRefsJson = JSON.stringify([
      { trackingNumber: "SYNTRK0000000500", carrier: null },
    ]);
    const planRes = await q.execute<{ "QUERY PLAN": unknown }>(sql`
      EXPLAIN (FORMAT JSON)
      WITH probe AS MATERIALIZED (
        SELECT
          ${shipmentTrackingKeySql(sql`b->>'trackingNumber'`)} AS tracking_key,
          b->>'carrier' AS carrier_key
        FROM jsonb_array_elements(${probeRefsJson}::jsonb) b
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
      SELECT s.id
      FROM "Shipment" s
      WHERE s.id = ANY(ARRAY(SELECT ms.id FROM matched_shipments ms))
        AND s."deletedAt" IS NULL
    `);
    const planText = JSON.stringify(planRes.rows[0]?.["QUERY PLAN"]);
    expect(planText).toContain("ShipmentTrackingKey_trackingKey_shipment_idx");
    expect(planText).toContain("Shipment_pkey");
    expect(planText).not.toContain('"Node Type":"Seq Scan"');

    // Also confirm shipmentIdentityCandidatesSql narrows to the exact single candidate.
    const hits = await q.execute<{ shortcode: string }>(sql`
      SELECT shortcode
      FROM ${shipmentIdentityCandidatesSql(
        sql`${probeRefsJson}::jsonb`,
        sql`'2026-02-01'::date`,
        sql`'2026-02-01'::date`,
      )} c
    `);
    expect(hits.rows).toEqual([{ shortcode: "SHIP-P00500" }]);
  });

  it("prevents X/Y vs Y/X extraTrackingNumbers deadlocks while allowing unrelated shipments to proceed concurrently", async () => {
    const capA = makeCapture("xy-left", [
      makePacket("WAVE2-KEY-X", {
        sourceShipmentKey: "pkg-left",
        extraTrackingNumbers: [
          {
            carrierId: null,
            carrierName: "Synthetic Carrier Beta",
            trackingNumber: "WAVE2-KEY-Y",
          },
        ],
      }),
    ]);
    const capB = makeCapture("xy-right", [
      makePacket("WAVE2-KEY-Y", {
        sourceShipmentKey: "pkg-right",
        extraTrackingNumbers: [
          {
            carrierId: null,
            carrierName: "Synthetic Carrier Alpha",
            trackingNumber: "WAVE2-KEY-X",
          },
        ],
      }),
    ]);

    // Run concurrent X+Y vs Y+X intake and verify zero 40P01 deadlocks and clean convergence.
    const [resA, resB] = await Promise.all([
      recordShipmentEvidence(ctx.db, capA, ctx.actor),
      recordShipmentEvidence(ctx.db, capB, ctx.actor),
    ]);
    expect(resA.shipmentIds).toHaveLength(1);
    expect(resB.shipmentIds).toHaveLength(1);
    expect(resA.shipmentIds[0]).toBe(resB.shipmentIds[0]);

    // Verify unrelated tracking key Z makes concurrent progress while a separate connection holds X & Y.
    await withRawPg(ctx.databaseUrl, async (holder) => {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:WAVE2-KEY-X', 0)),
                pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:WAVE2-KEY-Y', 0))`,
      );
      const unrelated = await recordShipmentEvidence(
        ctx.db,
        makeCapture("unrelated-z", [makePacket("WAVE2-KEY-Z")]),
        ctx.actor,
      );
      expect(unrelated.shipmentIds).toHaveLength(1);
      expect(unrelated.shipmentIds[0]).not.toBe(resA.shipmentIds[0]);
      await holder.query("ROLLBACK");
    });
  });

  it("revalidates expanded siblings after waiting without taking unsorted late locks and restarts cleanly", async () => {
    // Verify Wave C2g-2 complete retirement: ALL 9 retired shipment_* functions
    // (+ earlier removed helpers) and ALL 7 retired Shipment* triggers (+ earlier
    // removed trigger) are absent from pg_proc / pg_trigger.
    const removedProcs = await getDb(ctx.db).execute<{ proname: string }>(sql`
      SELECT proname
      FROM pg_proc
      WHERE proname IN (
        'shipment_event_day',
        'shipment_carrier_key',
        'shipment_tracking_key',
        'shipment_tracking_refs',
        'shipment_identity_window',
        'shipment_identity_candidates',
        'shipment_tracking_key_sync_trigger',
        'shipment_identity_lock',
        'shipment_identity_check',
        'shipment_acquire_tracking_locks',
        'shipment_tracking_key_sync'
      )
    `);
    expect(removedProcs.rows).toHaveLength(0);
    const removedTriggers = await getDb(ctx.db).execute<{ tgname: string }>(sql`
      SELECT tgname
      FROM pg_trigger
      WHERE tgname IN (
        'Shipment_identity_lock_stmt',
        'ShipmentObservation_identity_lock_stmt',
        'Shipment_identity_lock',
        'ShipmentObservation_identity_lock',
        'Shipment_tracking_key_sync',
        'Shipment_tracking_period_unique',
        'ShipmentObservation_tracking_period_unique',
        'ShipmentObservation_tracking_key_sync'
      )
      AND NOT tgisinternal
    `);
    expect(removedTriggers.rows).toHaveLength(0);

    // Seed a Shipment with tracking key M-KEY.
    const seeded = await recordShipmentEvidence(
      ctx.db,
      makeCapture("seed-m", [makePacket("M-KEY")]),
      ctx.actor,
    );
    expect(seeded.shipmentIds).toHaveLength(1);
    const [seededRow] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, seeded.shipmentIds[0]!));
    if (!seededRow) throw new Error("Missing seeded shipment");

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveBlockerPid!: (pid: number) => void;
      let markBlockerLocked!: () => void;
      let releaseBlocker!: () => void;
      const blockerPidPromise = new Promise<number>((resolve) => {
        resolveBlockerPid = resolve;
      });
      const blockerLockedPromise = new Promise<void>((resolve) => {
        markBlockerLocked = resolve;
      });
      const blockerGatePromise = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });

      const blockerPromise = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolveBlockerPid(pidRes.rows[0]!.pid);
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:A-KEY', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:M-KEY', 0)),
                 set_config('cubby.ship_lock_mode', 'per_key', true),
                 set_config('cubby.ship_locked_keys', E'A-KEY\nM-KEY', true)
        `);
        markBlockerLocked();
        await blockerGatePromise;

        // Blocker adds A-KEY (which sorts BEFORE M-KEY!) to the Shipment and commits!
        await updateShipmentRowWithIdentity(tx, seededRow.id, {
          extraTrackingNumbers: [
            {
              carrierId: null,
              carrierName: null,
              trackingNumber: "A-KEY",
            },
          ],
        });
      });

      let waiterPromise: Promise<unknown> | undefined;
      try {
        const blockerPid = await blockerPidPromise;
        await blockerLockedPromise;

        // Waiter calls TypeScript lockShipmentWrites requesting ONLY M-KEY (before A-KEY is a sibling)
        // and blocks on M-KEY.
        let resolveWaiterPid!: (pid: number) => void;
        const waiterPidPromise = new Promise<number>((resolve) => {
          resolveWaiterPid = resolve;
        });
        const pendingWaiter = withTransactionDatabase(ctx.db, async (txDb) => {
          const pidRes = await getDb(txDb).execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveWaiterPid(pidRes.rows[0]!.pid);
          await lockShipmentWrites(txDb, ["M-KEY"]);
        }).then(
          () => ({ ok: true as const }),
          (err: unknown) => ({
            ok: false as const,
            isLockSetChanged: err instanceof ShipmentLockSetChangedError,
            missingKeys:
              err instanceof ShipmentLockSetChangedError
                ? [...err.missingKeys]
                : [],
          }),
        );
        waiterPromise = pendingWaiter;

        const waiterPid = await waiterPidPromise;
        await waitForBlocked(observer, blockerPid, waiterPid);
        releaseBlocker();
        await blockerPromise;

        // Waiter wakes up, revalidates closure in TypeScript, sees A-KEY appeared,
        // and aborts cleanly with ShipmentLockSetChangedError (NOT a late lock or 40P01 deadlock!).
        const outcome = await pendingWaiter;
        expect(outcome).toEqual({
          ok: false,
          isLockSetChanged: true,
          missingKeys: ["A-KEY"],
        });
      } finally {
        releaseBlocker();
        await Promise.allSettled(
          waiterPromise ? [blockerPromise, waiterPromise] : [blockerPromise],
        );
      }
    });

    // Now verify the full public recordShipmentEvidence() entry point retries cleanly
    // when a concurrent writer expands the sibling key set while recordShipmentEvidence is waiting!
    const seeded2 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("seed-m2", [makePacket("M2-KEY")]),
      ctx.actor,
    );
    const [seededRow2] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, seeded2.shipmentIds[0]!));
    if (!seededRow2) throw new Error("Missing seeded2 shipment");

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveBlockerPid!: (pid: number) => void;
      let markBlockerLocked!: () => void;
      let releaseBlocker!: () => void;
      const blockerPidPromise = new Promise<number>((resolve) => {
        resolveBlockerPid = resolve;
      });
      const blockerLockedPromise = new Promise<void>((resolve) => {
        markBlockerLocked = resolve;
      });
      const blockerGatePromise = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });

      const blockerPromise = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolveBlockerPid(pidRes.rows[0]!.pid);
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:A2-KEY', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:M2-KEY', 0)),
                 set_config('cubby.ship_lock_mode', 'per_key', true),
                 set_config('cubby.ship_locked_keys', E'A2-KEY\nM2-KEY', true)
        `);
        markBlockerLocked();
        await blockerGatePromise;

        // Blocker adds A2-KEY (< M2-KEY) and commits.
        await updateShipmentRowWithIdentity(tx, seededRow2.id, {
          extraTrackingNumbers: [
            {
              carrierId: null,
              carrierName: null,
              trackingNumber: "A2-KEY",
            },
          ],
        });
      });

      let intakePromise: Promise<unknown> | undefined;
      try {
        const blockerPid = await blockerPidPromise;
        await blockerLockedPromise;

        const pendingIntake = recordShipmentEvidence(
          ctx.db,
          makeCapture("retry-m2", [
            makePacket("M2-KEY", {
              observations: [
                {
                  sourceEventKey: "scan-retry-2",
                  kind: "in_transit",
                  timeBasis: "stated_event",
                  time: { kind: "date", value: "2026-02-02" },
                  rawStatus: "In transit",
                  location: null,
                  carrierId: null,
                  carrierName: "Synthetic Carrier Alpha",
                  trackingNumber: "M2-KEY",
                },
              ],
            }),
          ]),
          ctx.actor,
        );
        intakePromise = pendingIntake;
        // Wait until recordShipmentEvidence's backend is blocked behind blocker.
        const deadline = Date.now() + 5_000;
        let blocked = false;
        while (Date.now() < deadline) {
          const res = await observer.query<{ cnt: number }>(
            `SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`,
            [blockerPid],
          );
          if ((res.rows[0]?.cnt ?? 0) > 0) {
            blocked = true;
            break;
          }
          await delay(20);
        }
        expect(blocked).toBe(true);
        releaseBlocker();
        await blockerPromise;

        const retried = await pendingIntake;
        expect(retried.shipmentIds).toEqual(seeded2.shipmentIds);
        expect(retried.insertedObservations).toBe(1);
      } finally {
        releaseBlocker();
        await Promise.allSettled(
          intakePromise ? [blockerPromise, intakePromise] : [blockerPromise],
        );
      }
    });
  });

  it("locks both OLD and NEW shipment keys when moving a ShipmentObservation between shipments", async () => {
    const s1 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("move-src", [
        makePacket("MOVE-OLD-KEY", {
          observations: [
            {
              sourceEventKey: "scan-keep",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2026-02-01" },
              rawStatus: "Keep scan",
              location: null,
              carrierId: null,
              carrierName: "Synthetic Carrier Alpha",
              trackingNumber: "MOVE-OLD-KEY",
            },
            {
              sourceEventKey: "scan-move",
              kind: "in_transit",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2026-02-02" },
              rawStatus: "Move scan",
              location: null,
              carrierId: null,
              carrierName: "Synthetic Carrier Alpha",
              trackingNumber: "MOVE-OLD-KEY",
            },
          ],
        }),
      ]),
      ctx.actor,
    );
    const s2 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("move-dst", [makePacket("MOVE-NEW-KEY")]),
      ctx.actor,
    );
    const q = getDb(ctx.db);
    const [row1] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, s1.shipmentIds[0]!));
    const [row2] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, s2.shipmentIds[0]!));
    if (!row1 || !row2) throw new Error("Missing shipments");

    const row1Obs = await q
      .select({ id: shipmentObservation.id, event: shipmentObservation.event })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, row1.id));
    const scanMoveObs = row1Obs.find(
      (o) => o.event.sourceEventKey === "scan-move",
    );
    const scanKeepObs = row1Obs.find(
      (o) => o.event.sourceEventKey === "scan-keep",
    );
    if (!scanMoveObs || !scanKeepObs) {
      throw new Error("Missing seeded observations");
    }

    await withRawPg(ctx.databaseUrl, async (holder, holderPid) =>
      withRawPg(ctx.databaseUrl, async (observer) => {
        // Hold ONLY the source shipment's tracking key MOVE-OLD-KEY (+ shared coarse lock).
        await holder.query("BEGIN");
        await holder.query(
          `SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                  pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:MOVE-OLD-KEY', 0))`,
        );

        // Moving one observation from row1 -> row2 MUST block specifically on MOVE-OLD-KEY
        // (even when the mover already holds the shared coarse lock)!
        let resolveMoverPid!: (pid: number) => void;
        const moverPidPromise = new Promise<number>((resolve) => {
          resolveMoverPid = resolve;
        });
        let movePromise: Promise<unknown> | undefined;
        let rolledBack = false;
        try {
          const pendingMove = withTransaction(ctx.db, async (tx) => {
            const pidRes = await tx.execute<{ pid: number }>(
              sql`SELECT pg_backend_pid()::int AS pid`,
            );
            resolveMoverPid(pidRes.rows[0]!.pid);
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0))`,
            );
            await updateShipmentObservationRowWithIdentity(tx, scanMoveObs.id, {
              shipmentId: row2.id,
            });
          });
          movePromise = pendingMove;

          const moverPid = await moverPidPromise;
          await waitForBlocked(observer, holderPid, moverPid);

          // Releasing MOVE-OLD-KEY lets the move complete cleanly.
          await holder.query("ROLLBACK");
          rolledBack = true;
          await pendingMove;
        } finally {
          if (!rolledBack) {
            await holder.query("ROLLBACK").catch(() => {});
          }
          if (movePromise) {
            await Promise.allSettled([movePromise]);
          }
        }

        const [moved] = await q
          .select({ shipmentId: shipmentObservation.shipmentId })
          .from(shipmentObservation)
          .where(eq(shipmentObservation.id, scanMoveObs.id));
        expect(moved?.shipmentId).toBe(row2.id);

        // In per_key mode holding ONLY the destination key, moving an observation
        // from row1 -> row2 MUST reject with P0001 naming the missing OLD key.
        const missingOld = await withTransaction(ctx.db, async (tx) => {
          await tx.execute(sql`
            SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                   pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:MOVE-NEW-KEY', 0)),
                   set_config('cubby.ship_lock_mode', 'per_key', true),
                   set_config('cubby.ship_locked_keys', 'MOVE-NEW-KEY', true)
          `);
          await updateShipmentObservationRowWithIdentity(tx, scanKeepObs.id, {
            shipmentId: row2.id,
          });
        }).then(
          () => ({ ok: true as const }),
          (err: unknown) => {
            const pg = findPgError(err);
            return {
              ok: false as const,
              code: pg?.code,
              constraint: pg?.constraint,
              detail: pg?.detail,
            };
          },
        );
        expect(missingOld).toEqual({
          ok: false,
          code: "P0001",
          constraint: "Shipment_lock_set_incomplete",
          detail: "MOVE-OLD-KEY",
        });
      }),
    );
  });

  it("serializes guarded Shipment updates before taking row locks and fences soft-deleted restore and trackingless transitions under REPEATABLE READ", async () => {
    // 1. Guarded Shipment update vs per_key lock holder: statement-level lock
    //    acquires exclusive coarse lock BEFORE taking any row lock, so the
    //    per_key holder can UPDATE the same row without 40P01 deadlock!
    const seeded = await recordShipmentEvidence(
      ctx.db,
      makeCapture("direct-sql-race", [makePacket("DIRECT-SQL-KEY")]),
      ctx.actor,
    );
    const q = getDb(ctx.db);
    const [shipRow] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, seeded.shipmentIds[0]!));
    if (!shipRow) throw new Error("Missing shipment");

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolvePerKeyPid!: (pid: number) => void;
      let markPerKeyLocked!: () => void;
      let releasePerKey!: () => void;
      const perKeyPidP = new Promise<number>((resolve) => {
        resolvePerKeyPid = resolve;
      });
      const perKeyLockedP = new Promise<void>((resolve) => {
        markPerKeyLocked = resolve;
      });
      const perKeyGateP = new Promise<void>((resolve) => {
        releasePerKey = resolve;
      });

      const perKeyPromise = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolvePerKeyPid(pidRes.rows[0]!.pid);
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:DIRECT-SQL-KEY', 0)),
                 set_config('cubby.ship_lock_mode', 'per_key', true),
                 set_config('cubby.ship_locked_keys', 'DIRECT-SQL-KEY', true)
        `);
        markPerKeyLocked();
        await perKeyGateP;

        // perKeyTx can now update the Shipment row with ZERO deadlock!
        await updateShipmentRowWithIdentity(tx, shipRow.id, {
          trackingNumber: "direct-sql-key",
        });
      });

      let directUpdate: Promise<unknown> | undefined;
      try {
        const perKeyPid = await perKeyPidP;
        await perKeyLockedP;

        // Guarded soft-delete starts BEFORE perKeyTx touches the Shipment row.
        // Because prepareShipmentRowsWriteGuard takes the exclusive coarse lock
        // BEFORE FOR NO KEY UPDATE, directTx waits BEFORE taking any row lock!
        let resolveDirectPid!: (pid: number) => void;
        const directPidP = new Promise<number>((resolve) => {
          resolveDirectPid = resolve;
        });
        const pendingDirect = withTransaction(ctx.db, async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveDirectPid(pidRes.rows[0]!.pid);
          await softDeleteShipmentsWithIdentity(tx, [shipRow.id], new Date());
        });
        directUpdate = pendingDirect;

        const directPid = await directPidP;
        await waitForBlocked(observer, perKeyPid, directPid);
        releasePerKey();

        await perKeyPromise;
        await pendingDirect;
      } finally {
        releasePerKey();
        await Promise.allSettled(
          directUpdate ? [perKeyPromise, directUpdate] : [perKeyPromise],
        );
      }
    });

    // 2. Soft-deleted Shipment restore vs ShipmentObservation update under
    //    REPEATABLE READ: both must share revision key 'tracking:DIRECT-SQL-KEY'
    //    even though ShipmentTrackingKey has 0 rows while deleted.
    const [shipObs] = await q
      .select({ id: shipmentObservation.id, event: shipmentObservation.event })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, shipRow.id));
    if (!shipObs) throw new Error("Missing shipment observation");

    await withRawPg(ctx.databaseUrl, async (observer) => {
      const remainingKeys = await q
        .select({ trackingKey: shipmentTrackingKey.trackingKey })
        .from(shipmentTrackingKey)
        .where(eq(shipmentTrackingKey.shipmentId, shipRow.id));
      expect(remainingKeys).toHaveLength(0);

      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let markTx1Snap!: () => void;
      let markTx2Snap!: () => void;
      let markTx1Written!: () => void;
      let releaseTx1!: () => void;
      const tx1PidP = new Promise<number>((resolve) => {
        resolveTx1Pid = resolve;
      });
      const tx2PidP = new Promise<number>((resolve) => {
        resolveTx2Pid = resolve;
      });
      const tx1SnapP = new Promise<void>((resolve) => {
        markTx1Snap = resolve;
      });
      const tx2SnapP = new Promise<void>((resolve) => {
        markTx2Snap = resolve;
      });
      const tx1WrittenP = new Promise<void>((resolve) => {
        markTx1Written = resolve;
      });
      const tx1GateP = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      // tx1 updates observation on soft-deleted shipment (must bump tracking:DIRECT-SQL-KEY).
      const tx1Promise = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx1Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx1Snap();
          await tx2SnapP;

          await updateShipmentObservationRowWithIdentity(tx, shipObs.id, {
            event: {
              ...shipObs.event,
              time: { kind: "date", value: "2026-02-03" },
            },
          });
          markTx1Written();
          await tx1GateP;
        },
        { isolationLevel: "repeatable read" },
      );

      // tx2 restores the soft-deleted shipment concurrently in REPEATABLE READ.
      const restorePromise = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx2Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx2Snap();
          await tx1SnapP;
          await tx1WrittenP;

          await restoreShipmentsWithIdentity(tx, [shipRow.id]);
        },
        { isolationLevel: "repeatable read" },
      ).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          code: findPgError(err)?.code,
        }),
      );

      try {
        const [tx1Pid, tx2Pid] = await Promise.all([tx1PidP, tx2PidP]);
        await waitForBlocked(observer, tx1Pid, tx2Pid);
        releaseTx1();

        await tx1Promise;
        expect(await restorePromise).toEqual({ ok: false, code: "40001" });
      } finally {
        markTx1Snap();
        markTx2Snap();
        markTx1Written();
        releaseTx1();
        await Promise.allSettled([tx1Promise, restorePromise]);
      }
    });

    // 3. Trackingless Shipment transition to tracked vs ShipmentObservation update
    //    under REPEATABLE READ: both must share 'tracking:shipment:<id>'.
    const [cap] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "tracking_page:rr-trackingless",
        checksum: "rr-trackingless-checksum",
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/rr-tl",
          externalKey: "rr-tl",
          capturedAt: "2026-02-01T12:00:00Z",
          content: "synthetic",
        },
        actorUserId: ctx.actor.userId,
      })
      .returning();
    if (!cap) throw new Error("Expected capture");
    const tlId = parseEntityId(
      "shipment",
      "30000000-0000-4000-8000-000000000001",
    );
    let tlObsId = "";
    let tlObsEvent!: (typeof shipmentObservation.$inferInsert)["event"];
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const tq = getDb(txDb);
      await insertShipmentWithIdentity(txDb, {
        id: tlId,
        shortcode: "SHIP-W2TL",
        name: "Synthetic trackingless",
        trackingNumber: null,
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const [pkg] = await tq
        .insert(shipmentSourcePackage)
        .values({
          shipmentId: tlId,
          sourceKey: cap.sourceKey,
          packageKey: "pkg-tl",
        })
        .returning();
      const createdObs = await insertShipmentObservationWithIdentity(txDb, {
        shipmentId: tlId,
        sourceCaptureId: cap.id,
        sourceKey: cap.sourceKey,
        sourcePackageId: pkg!.id,
        occurrenceKey: "occ-tl",
        fingerprint: "fp-tl",
        event: {
          sourceEventKey: "ev-tl",
          kind: "carrier_possession",
          timeBasis: "stated_event",
          time: { kind: "date", value: "2026-02-01" },
          rawStatus: "Scan",
          location: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: null,
        },
        firstSeenAt: new Date("2026-02-02T08:00:00Z"),
        lastSeenAt: new Date("2026-02-02T08:00:00Z"),
      });
      tlObsId = createdObs.id;
      tlObsEvent = createdObs.event;
    });

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let markTx1Snap!: () => void;
      let markTx2Snap!: () => void;
      let markTx1Written!: () => void;
      let releaseTx1!: () => void;
      const tx1PidP = new Promise<number>((resolve) => {
        resolveTx1Pid = resolve;
      });
      const tx2PidP = new Promise<number>((resolve) => {
        resolveTx2Pid = resolve;
      });
      const tx1SnapP = new Promise<void>((resolve) => {
        markTx1Snap = resolve;
      });
      const tx2SnapP = new Promise<void>((resolve) => {
        markTx2Snap = resolve;
      });
      const tx1WrittenP = new Promise<void>((resolve) => {
        markTx1Written = resolve;
      });
      const tx1GateP = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      const tx1Promise = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx1Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx1Snap();
          await tx2SnapP;

          await updateShipmentObservationRowWithIdentity(tx, tlObsId, {
            event: {
              ...tlObsEvent,
              time: { kind: "date", value: "2026-02-04" },
            },
          });
          markTx1Written();
          await tx1GateP;
        },
        { isolationLevel: "repeatable read" },
      );

      const assignKeyPromise = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx2Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx2Snap();
          await tx1SnapP;
          await tx1WrittenP;

          await updateShipmentRowWithIdentity(tx, tlId, {
            trackingNumber: "TL-NOW-KEYED",
          });
        },
        { isolationLevel: "repeatable read" },
      ).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          code: findPgError(err)?.code,
        }),
      );

      try {
        const [tx1Pid, tx2Pid] = await Promise.all([tx1PidP, tx2PidP]);
        await waitForBlocked(observer, tx1Pid, tx2Pid);
        releaseTx1();

        await tx1Promise;
        expect(await assignKeyPromise).toEqual({ ok: false, code: "40001" });
      } finally {
        markTx1Snap();
        markTx2Snap();
        markTx1Written();
        releaseTx1();
        await Promise.allSettled([tx1Promise, assignKeyPromise]);
      }
    });
  });

  it("preserves mixed-version old-worker lock compatibility and prevents overlapping identities on observation insert during tracking-key change", async () => {
    // 1. Mixed-version rolling-deploy check: two concurrent old-worker transactions
    //    acquire shared coarse + disjoint per-key locks WITHOUT setting cubby.ship_lock_mode.
    //    The statement-level lock helper must detect the already-held coarse lock in pg_locks
    //    and avoid upgrading shared -> exclusive (zero 40P01 deadlock).
    const sA = await recordShipmentEvidence(
      ctx.db,
      makeCapture("old-worker-a", [makePacket("OLD-WORKER-A")]),
      ctx.actor,
    );
    const sB = await recordShipmentEvidence(
      ctx.db,
      makeCapture("old-worker-b", [makePacket("OLD-WORKER-B")]),
      ctx.actor,
    );
    const [rowA] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, sA.shipmentIds[0]!));
    const [rowB] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, sB.shipmentIds[0]!));
    if (!rowA || !rowB) throw new Error("Missing shipments");

    let markOld1Held!: () => void;
    let markOld2Held!: () => void;
    const old1HeldP = new Promise<void>((resolve) => {
      markOld1Held = resolve;
    });
    const old2HeldP = new Promise<void>((resolve) => {
      markOld2Held = resolve;
    });

    const old1Promise = withTransaction(ctx.db, async (tx) => {
      try {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:OLD-WORKER-A', 0))
        `);
      } finally {
        markOld1Held();
      }
      await old2HeldP;
      await updateShipmentRowWithIdentity(tx, rowA.id, {
        trackingNumber: "old-worker-a",
      });
    });
    const old2Promise = withTransaction(ctx.db, async (tx) => {
      try {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:OLD-WORKER-B', 0))
        `);
      } finally {
        markOld2Held();
      }
      await old1HeldP;
      await updateShipmentRowWithIdentity(tx, rowB.id, {
        trackingNumber: "old-worker-b",
      });
    });
    try {
      await Promise.all([old1Promise, old2Promise]);
    } finally {
      markOld1Held();
      markOld2Held();
      await Promise.allSettled([old1Promise, old2Promise]);
    }

    // 2. Guarded ShipmentObservation insert waiting behind a concurrent
    //    tracking-key change must wait at statement start so it never locks the
    //    stale OLD key and admits two overlapping identities on NEW-INS-K.
    const s1 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("ins-race-s1", [
        makePacket("OLD-INS-K", {
          observations: [
            {
              sourceEventKey: "ins-s1-1",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2026-03-15" },
              rawStatus: "Scan 1",
              location: null,
              carrierId: null,
              carrierName: "Synthetic Carrier Alpha",
              trackingNumber: "OLD-INS-K",
            },
          ],
        }),
      ]),
      ctx.actor,
    );
    await recordShipmentEvidence(
      ctx.db,
      makeCapture("ins-race-s2", [
        makePacket("NEW-INS-K", {
          observations: [
            {
              sourceEventKey: "ins-s2-1",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2026-06-10" },
              rawStatus: "Scan 2",
              location: null,
              carrierId: null,
              carrierName: "Synthetic Carrier Alpha",
              trackingNumber: "NEW-INS-K",
            },
          ],
        }),
      ]),
      ctx.actor,
    );
    const [ship1] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, s1.shipmentIds[0]!));
    const [obs1] = await getDb(ctx.db)
      .select({
        sourceCaptureId: shipmentObservation.sourceCaptureId,
        sourceKey: shipmentObservation.sourceKey,
        sourcePackageId: shipmentObservation.sourcePackageId,
      })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, ship1!.id))
      .limit(1);
    if (!ship1 || !obs1) throw new Error("Missing seeded shipment/observation");

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let markTx1Updated!: () => void;
      let releaseTx1!: () => void;
      const tx1PidP = new Promise<number>((resolve) => {
        resolveTx1Pid = resolve;
      });
      const tx2PidP = new Promise<number>((resolve) => {
        resolveTx2Pid = resolve;
      });
      const tx1UpdatedP = new Promise<void>((resolve) => {
        markTx1Updated = resolve;
      });
      const tx1GateP = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      const tx1Promise = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolveTx1Pid(pidRes.rows[0]!.pid);
        // tx1 moves ship1 from OLD-INS-K -> NEW-INS-K (valid since 2026-03-15 is 87 days before 2026-06-10).
        await updateShipmentRowWithIdentity(tx, ship1.id, {
          trackingNumber: "NEW-INS-K",
        });
        markTx1Updated();
        await tx1GateP;
      });

      // tx2 concurrently inserts an observation dated 2026-04-20 on ship1
      // (36 days after 2026-03-15, but only 51 days before s2's 2026-06-10!).
      const insertPromise = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolveTx2Pid(pidRes.rows[0]!.pid);
        await tx1UpdatedP;
        await insertShipmentObservationWithIdentity(tx, {
          shipmentId: ship1.id,
          sourceCaptureId: obs1.sourceCaptureId,
          sourceKey: obs1.sourceKey,
          sourcePackageId: obs1.sourcePackageId,
          occurrenceKey: "ins-race-2",
          fingerprint: "fp-ins-race-2",
          event: {
            sourceEventKey: "ins-race-ev-2",
            kind: "carrier_possession",
            timeBasis: "stated_event",
            time: { kind: "date", value: "2026-04-20" },
            rawStatus: "Scan 2026-04-20",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: "OLD-INS-K",
          },
          firstSeenAt: new Date("2026-04-20T08:00:00Z"),
          lastSeenAt: new Date("2026-04-20T08:00:00Z"),
        });
      }).then(
        () => ({ ok: true as const }),
        (err: unknown) => {
          const pg = findPgError(err);
          return {
            ok: false as const,
            code: pg?.code,
            constraint: pg?.constraint,
          };
        },
      );

      try {
        const [tx1Pid, tx2Pid] = await Promise.all([tx1PidP, tx2PidP]);
        await waitForBlocked(observer, tx1Pid, tx2Pid);
        releaseTx1();

        await tx1Promise;
        const outcome = await insertPromise;
        expect(outcome).toEqual({
          ok: false,
          code: "23505",
          constraint: "Shipment_tracking_period_unique",
        });
      } finally {
        markTx1Updated();
        releaseTx1();
        await Promise.allSettled([tx1Promise, insertPromise]);
      }
    });
  });

  it("fences REPEATABLE READ stale snapshots with 40001 instead of admitting duplicates", async () => {
    const q = getDb(ctx.db);
    const [cap] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "tracking_page:rr-fence",
        checksum: "rr-fence-checksum",
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/rr",
          externalKey: "rr-fence",
          capturedAt: "2026-02-01T12:00:00Z",
          content: "synthetic",
        },
        actorUserId: ctx.actor.userId,
      })
      .returning();
    if (!cap) throw new Error("Expected capture");

    // Pre-seed the ShipmentIdentityLock row so both REPEATABLE READ snapshots see it.
    await q.execute(
      sql`INSERT INTO "ShipmentIdentityLock" (key, revision) VALUES ('tracking:RR-FENCE-KEY', 1) ON CONFLICT DO NOTHING`,
    );

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let markTx1Snap!: () => void;
      let markTx2Snap!: () => void;
      let markTx1Written!: () => void;
      let releaseTx1!: () => void;
      const tx1PidP = new Promise<number>((resolve) => {
        resolveTx1Pid = resolve;
      });
      const tx2PidP = new Promise<number>((resolve) => {
        resolveTx2Pid = resolve;
      });
      const tx1SnapP = new Promise<void>((resolve) => {
        markTx1Snap = resolve;
      });
      const tx2SnapP = new Promise<void>((resolve) => {
        markTx2Snap = resolve;
      });
      const tx1WrittenP = new Promise<void>((resolve) => {
        markTx1Written = resolve;
      });
      const tx1GateP = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      const id1 = parseEntityId(
        "shipment",
        "20000000-0000-4000-8000-000000000001",
      );
      const id2 = parseEntityId(
        "shipment",
        "20000000-0000-4000-8000-000000000002",
      );

      const tx1Promise = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx1Pid(pidRes.rows[0]!.pid);
          // Force both snapshots to materialize before either writes.
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx1Snap();
          await tx2SnapP;

          await insertShipmentWithIdentity(tx, {
            id: id1,
            shortcode: "SHIP-RR1",
            name: "RR 1",
            trackingNumber: "RR-FENCE-KEY",
            extraTrackingNumbers: [],
            purpose: "incoming",
          });
          const [pkg1] = await tx
            .insert(shipmentSourcePackage)
            .values({
              shipmentId: id1,
              sourceKey: "tracking_page:rr-fence",
              packageKey: "rr-pkg-1",
            })
            .returning();
          await insertShipmentObservationWithIdentity(tx, {
            shipmentId: id1,
            sourceCaptureId: cap.id,
            sourceKey: "tracking_page:rr-fence",
            sourcePackageId: pkg1!.id,
            occurrenceKey: "rr-1",
            fingerprint: "rr-fp-1",
            event: {
              sourceEventKey: "rr-ev-1",
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2026-02-01" },
              rawStatus: "Scan",
              location: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: "RR-FENCE-KEY",
            },
            firstSeenAt: new Date("2026-02-02T08:00:00Z"),
            lastSeenAt: new Date("2026-02-02T08:00:00Z"),
          });
          markTx1Written();
          await tx1GateP;
        },
        { isolationLevel: "repeatable read" },
      );

      const tx2Insert = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx2Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx2Snap();
          await tx1SnapP;
          await tx1WrittenP;

          await insertShipmentWithIdentity(tx, {
            id: id2,
            shortcode: "SHIP-RR2",
            name: "RR 2",
            trackingNumber: "RR-FENCE-KEY",
            extraTrackingNumbers: [],
            purpose: "incoming",
          });
        },
        { isolationLevel: "repeatable read" },
      ).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          code: findPgError(err)?.code,
        }),
      );

      try {
        const [tx1Pid, tx2Pid] = await Promise.all([tx1PidP, tx2PidP]);
        await waitForBlocked(observer, tx1Pid, tx2Pid);
        releaseTx1();

        await tx1Promise;
        const tx2Outcome = await tx2Insert;
        expect(tx2Outcome).toEqual({ ok: false, code: "40001" });
      } finally {
        markTx1Snap();
        markTx2Snap();
        markTx1Written();
        releaseTx1();
        await Promise.allSettled([tx1Promise, tx2Insert]);
      }
    });
  });

  it("detects wrapped caller transactions via boundTransaction, leaves no durable rows on outer rollback, and refuses shared-to-exclusive upgrade", async () => {
    // 1. Inside withTransactionDatabase (wrapped Database handle!), writeShipmentEvidence
    //    must take the exclusive caller-tx path (cubby.ship_lock_mode = 'exclusive')
    //    and roll back all evidence cleanly when the outer transaction aborts.
    let observedMode = "";
    await expect(
      withTransactionDatabase(ctx.db, async (txDb) => {
        await recordShipmentEvidence(
          txDb,
          makeCapture("wrapped-tx", [makePacket("WRAPPED-TX-KEY")]),
          ctx.actor,
        );
        const rows = await getDb(txDb).execute<{ mode: string }>(
          sql`SELECT current_setting('cubby.ship_lock_mode', true) AS mode`,
          "objects",
        );
        observedMode = rows[0]?.mode ?? "";
        throw new Error("force outer rollback");
      }),
    ).rejects.toThrow("force outer rollback");

    expect(observedMode).toBe("exclusive");
    const leftover = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.trackingNumber, "WRAPPED-TX-KEY"));
    expect(leftover).toHaveLength(0);

    // 2. Inside a shared withMoneyScope transaction, recordShipmentEvidence must refuse
    //    with MoneyLockUpgradeError rather than silently bypassing the caller-tx check.
    await expect(
      withMoneyScope(ctx.db, ["product:wave2-test"], async (txDb) => {
        await recordShipmentEvidence(
          txDb,
          makeCapture("shared-scope", [makePacket("SHARED-SCOPE-KEY")]),
          ctx.actor,
        );
      }),
    ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
  });
});
