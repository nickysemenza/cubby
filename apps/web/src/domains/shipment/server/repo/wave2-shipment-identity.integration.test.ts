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
import { describe, expect, it, vi } from "vite-plus/test";

import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import type { DrizzleTransaction } from "~/server/db";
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
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
  shipmentTrackingRefsSql,
} from "./shipment-identity-sql";
import {
  insertShipmentObservationWithIdentity,
  insertShipmentWithIdentity,
  lockShipmentWrites,
  syncShipmentTrackingKeys,
  updateShipmentObservationsWithIdentity,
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
    for (const [id, shortcode, name] of [
      [carrierAId, "VEN-W2AA", "Carrier Alpha"],
      [carrierBId, "VEN-W2BB", "Carrier Beta"],
      [carrierCId, "VEN-W2CC", "Carrier Gamma"],
      [carrierDId, "VEN-W2DD", "Carrier Delta"],
    ] as const) {
      await q.execute(
        sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${id}::uuid, ${"vendor"}, ${shortcode}) ON CONFLICT DO NOTHING`,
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
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${partyId}::uuid, ${"ledgerParty"}, 'LPY-W2EE')`,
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
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${emailId}::uuid, ${"email"}, 'EML-W2EF')`,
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
    await updateShipmentRowWithIdentity(ctx.db, ship2Id, {
      deletedAt: new Date("2026-03-01T00:00:00Z"),
    });
    const deletedKeys = await q
      .select()
      .from(shipmentTrackingKey)
      .where(eq(shipmentTrackingKey.shipmentId, ship2Id));
    expect(deletedKeys).toHaveLength(0);

    await updateShipmentRowWithIdentity(ctx.db, ship2Id, { deletedAt: null });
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
    const candidateQuery = sql`
      SELECT shortcode
      FROM ${shipmentIdentityCandidatesSql(
        sql`${probeRefsJson}::jsonb`,
        sql`'2026-02-01'::date`,
        sql`'2026-02-01'::date`,
      )} c
    `;
    const planRes = await q.execute<{ "QUERY PLAN": unknown }>(
      sql`EXPLAIN (FORMAT JSON) ${candidateQuery}`,
    );
    type PlanNode = {
      "Node Type"?: string;
      "Relation Name"?: string;
      "Index Name"?: string;
      Plans?: PlanNode[];
    };
    const collectNodes = (node: PlanNode): PlanNode[] => [
      node,
      ...(node.Plans?.flatMap(collectNodes) ?? []),
    ];
    const rootPlans = planRes.rows[0]?.["QUERY PLAN"] as
      | Array<{ Plan: PlanNode }>
      | undefined;
    const nodes = rootPlans?.flatMap((entry) => collectNodes(entry.Plan)) ?? [];
    expect(
      nodes.some(
        (node) =>
          node["Index Name"] === "ShipmentTrackingKey_trackingKey_shipment_idx",
      ),
    ).toBe(true);
    expect(nodes.some((node) => node["Index Name"] === "Shipment_pkey")).toBe(
      true,
    );
    expect(
      nodes.filter(
        (node) =>
          node["Node Type"] === "Seq Scan" &&
          (node["Relation Name"] === "Shipment" ||
            node["Relation Name"] === "ShipmentTrackingKey"),
      ),
    ).toEqual([]);

    const hits = await q.execute<{ shortcode: string }>(candidateQuery);
    expect(hits.rows).toEqual([{ shortcode: "SHIP-P00500" }]);
  });

  it("books crossed X/Y and Y/X numbers at once as one Shipment without a deadlock", async () => {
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
  });

  /** Runs `blocked` while another transaction holds the lock, then lets `held` write and commit first. */
  async function writeBehindLock<T>(
    held: (tx: DrizzleTransaction) => Promise<unknown>,
    blocked: () => Promise<T>,
    lock: (tx: DrizzleTransaction) => Promise<unknown> = lockShipmentWrites,
  ): Promise<T> {
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const holder = withTransaction(ctx.db, async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid()::int AS pid`,
      );
      await lock(tx);
      locked.resolve(rows[0]!.pid);
      await release.promise;
      await held(tx);
    });
    holder.catch(locked.reject);
    const holderPid = await locked.promise;
    const waiting = blocked();
    try {
      await withRawPg(ctx.databaseUrl, async (observer) => {
        await vi.waitFor(
          async () => {
            const { rowCount } = await observer.query(
              `SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`,
              [holderPid],
            );
            expect(rowCount).toBeGreaterThan(0);
          },
          { timeout: 5_000 },
        );
      });
    } finally {
      release.resolve();
      await Promise.allSettled([holder, waiting]);
    }
    await holder;
    return waiting;
  }

  const seedShipment = async (key: string, packet: ShipmentEvidence) => {
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      makeCapture(key, [packet]),
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, shipmentIds[0]!));
    if (!row) throw new Error("Missing seeded Shipment");
    return row;
  };

  it("matches a number another writer added while intake waited", async () => {
    const row = await seedShipment("seed-m2", makePacket("M2-KEY"));
    const booked = await writeBehindLock(
      (tx) =>
        updateShipmentRowWithIdentity(tx, row.id, {
          extraTrackingNumbers: [
            { carrierId: null, carrierName: null, trackingNumber: "A2-KEY" },
          ],
        }),
      () =>
        recordShipmentEvidence(
          ctx.db,
          makeCapture("wait-a2", [makePacket("A2-KEY")]),
          ctx.actor,
        ),
    );
    expect(booked.shipmentIds).toEqual([row.shortcode]);
  });

  it("waits for the previous Worker's numbered intake, which shares the lock", async () => {
    // The previous Worker holds this lock shared plus one lock per number.
    const booked = await writeBehindLock(
      async () => {},
      () =>
        recordShipmentEvidence(
          ctx.db,
          makeCapture("old-worker", [makePacket("OLD-WORKER-KEY")]),
          ctx.actor,
        ),
      (tx) =>
        tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:OTHER-KEY', 0))`),
    );
    expect(booked.shipmentIds).toHaveLength(1);
  });

  it("checks the Shipment an observation leaves", async () => {
    const from = await seedShipment("move-src", makePacket("MOVE-OLD-KEY"));
    const to = await seedShipment("move-dst", makePacket("MOVE-NEW-KEY"));
    const move = updateShipmentObservationsWithIdentity(
      ctx.db,
      eq(shipmentObservation.shipmentId, from.id),
      { shipmentId: to.id },
    );
    // A tracked Shipment needs a dated event, and this move takes its only one.
    await expect(move).rejects.toMatchObject({
      constraint: "Shipment_tracking_period_check",
    });
  });

  it("waits for the lock before locking the row it deletes", async () => {
    const row = await seedShipment("delete-race", makePacket("DELETE-KEY"));
    await writeBehindLock(
      (tx) =>
        updateShipmentRowWithIdentity(tx, row.id, {
          trackingNumber: "delete-key",
        }),
      () =>
        updateShipmentRowWithIdentity(ctx.db, row.id, {
          deletedAt: new Date(),
        }),
    );
    const [deleted] = await getDb(ctx.db)
      .select({
        trackingNumber: shipment.trackingNumber,
        deletedAt: shipment.deletedAt,
      })
      .from(shipment)
      .where(eq(shipment.id, row.id));
    expect(deleted).toEqual({
      trackingNumber: "delete-key",
      deletedAt: expect.any(Date),
    });
  });

  it("prevents overlapping identities on observation insert during tracking-key change", async () => {
    // An observation insert waiting behind a tracking-key change is checked
    // against the new key, so NEW-INS-K never holds two overlapping identities.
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

  it("detects wrapped caller transactions via boundTransaction, leaves no durable rows on outer rollback, and refuses shared-to-exclusive upgrade", async () => {
    // 1. Evidence written inside a caller's transaction rolls back with it.
    await expect(
      withTransactionDatabase(ctx.db, async (txDb) => {
        await recordShipmentEvidence(
          txDb,
          makeCapture("wrapped-tx", [makePacket("WRAPPED-TX-KEY")]),
          ctx.actor,
        );
        throw new Error("force outer rollback");
      }),
    ).rejects.toThrow("force outer rollback");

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
