import { setTimeout as delay } from "node:timers/promises";

import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  RecordShipmentEvidenceInput,
  ShipmentEvidence,
} from "@cubby/schemas/shipment-evidence";
import { shipmentTrackingIdentityNumber } from "@cubby/schemas/shipment-fields";
import { eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { applyRecognizedCarriers } from "~/domains/purchase-import/server/repo/recognized-carriers";
import {
  editShipmentObservation,
  mergeShipment,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import {
  shipmentCarrierKeySql,
  shipmentEventDaySql,
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
  shipmentTrackingRefsSql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import {
  insertShipmentObservationWithIdentity,
  insertShipmentWithIdentity,
  reassignShipmentObservationsByShipmentWithIdentity,
  reassignShipmentObservationsBySourcePackageWithIdentity,
  restoreShipmentsWithIdentity,
  SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
  softDeleteShipmentsWithIdentity,
  updateShipmentObservationRowWithIdentity,
  updateShipmentRowWithIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import type { Database } from "~/server/db/database";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { repositorySavepoint } from "~/server/db/repository-access.boundary";
import {
  email,
  ledgerParty,
  shipment,
  shipmentIdentityLock,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentTrackingKey,
  vendor,
} from "~/server/db/schema";
import {
  findPgError,
  isIntegrityViolation,
  isUniqueViolation,
} from "~/server/errors/db-errors";
import { findShipmentFulfillmentAnomalies } from "~/server/generic/problems/repo/detectors-integrity";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";

const SHIPMENT_IDENTITY_TRIGGER_NAMES = [
  "Shipment_identity_lock_stmt",
  "ShipmentObservation_identity_lock_stmt",
  "Shipment_identity_lock",
  "ShipmentObservation_identity_lock",
  "Shipment_tracking_key_sync",
  "Shipment_tracking_period_unique",
  "ShipmentObservation_tracking_period_unique",
] as const;

const SHIPMENT_IDENTITY_FUNCTION_NAMES = [
  "shipment_event_day",
  "shipment_carrier_key",
  "shipment_tracking_key",
  "shipment_tracking_refs",
  "shipment_identity_window",
  "shipment_identity_candidates",
  "shipment_tracking_key_sync_trigger",
  "shipment_identity_lock",
  "shipment_identity_check",
] as const;

async function countShipmentTriggersAndFunctions(db: Database): Promise<{
  triggers: number;
  functions: number;
}> {
  const [trigRes, fnRes] = await Promise.all([
    getDb(db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM pg_trigger
      WHERE tgname = ANY(ARRAY[
        'Shipment_identity_lock_stmt',
        'ShipmentObservation_identity_lock_stmt',
        'Shipment_identity_lock',
        'ShipmentObservation_identity_lock',
        'Shipment_tracking_key_sync',
        'Shipment_tracking_period_unique',
        'ShipmentObservation_tracking_period_unique'
      ])
      AND NOT tgisinternal
    `),
    getDb(db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM pg_proc
      WHERE proname = ANY(ARRAY[
        'shipment_event_day',
        'shipment_carrier_key',
        'shipment_tracking_key',
        'shipment_tracking_refs',
        'shipment_identity_window',
        'shipment_identity_candidates',
        'shipment_tracking_key_sync_trigger',
        'shipment_identity_lock',
        'shipment_identity_check'
      ])
    `),
  ]);
  return {
    triggers: trigRes.rows[0]?.count ?? 0,
    functions: fnRes.rows[0]?.count ?? 0,
  };
}

async function dropAllShipmentIdentityTriggersAndFunctions(
  db: Database,
): Promise<void> {
  const q = getDb(db);
  await q.execute(sql`
    DROP TRIGGER IF EXISTS "Shipment_identity_lock_stmt" ON "Shipment";
    DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock_stmt" ON "ShipmentObservation";
    DROP TRIGGER IF EXISTS "Shipment_identity_lock" ON "Shipment";
    DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock" ON "ShipmentObservation";
    DROP TRIGGER IF EXISTS "Shipment_tracking_key_sync" ON "Shipment";
    DROP TRIGGER IF EXISTS "Shipment_tracking_period_unique" ON "Shipment";
    DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_period_unique" ON "ShipmentObservation";
    DROP FUNCTION IF EXISTS shipment_identity_check();
    DROP FUNCTION IF EXISTS shipment_identity_lock();
    DROP FUNCTION IF EXISTS shipment_tracking_key_sync_trigger();
    DROP FUNCTION IF EXISTS shipment_identity_candidates(jsonb, date, date);
    DROP FUNCTION IF EXISTS shipment_identity_window(uuid);
    DROP FUNCTION IF EXISTS shipment_tracking_refs(uuid);
    DROP FUNCTION IF EXISTS shipment_tracking_key(text);
    DROP FUNCTION IF EXISTS shipment_carrier_key(text);
    DROP FUNCTION IF EXISTS shipment_event_day(jsonb);
  `);
}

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

async function seedPlainCapture(
  db: Database,
  userId: (typeof shipmentSourceCapture.$inferInsert)["actorUserId"],
  suffix: string,
) {
  const [cap] = await getDb(db)
    .insert(shipmentSourceCapture)
    .values({
      sourceKey: `tracking_page:c2g-${suffix}`,
      checksum: `c2g-checksum-${suffix}`,
      source: {
        kind: "tracking_page",
        url: `https://carrier.example/c2g/${suffix}`,
        externalKey: `c2g-${suffix}`,
        capturedAt: "2026-02-01T12:00:00Z",
        content: `synthetic ${suffix}`,
      },
      actorUserId: userId,
    })
    .returning();
  if (!cap) throw new Error("Expected capture");
  return cap;
}

async function seedVendorRow(
  db: Database,
  idHex: string,
  shortcode: string,
  name: string,
) {
  const id = parseEntityId("vendor", idHex);
  const q = getDb(db);
  const vendorKind = entitySchema.enum.vendor;
  await q.execute(
    sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${id}::uuid, ${vendorKind}, ${shortcode}) ON CONFLICT DO NOTHING`,
  );
  await q.insert(vendor).values({ id, shortcode, name }).onConflictDoNothing();
  return id;
}

async function seedPackage(
  db: Database,
  shipmentId: string,
  sourceKey: string,
  packageKey: string,
) {
  const [pkg] = await getDb(db)
    .insert(shipmentSourcePackage)
    .values({
      shipmentId: parseEntityId("shipment", shipmentId),
      sourceKey,
      packageKey,
    })
    .returning();
  if (!pkg) throw new Error("Expected source package");
  return pkg;
}

function makeObservationInsert(args: {
  shipmentId: string;
  captureId: string;
  sourceKey: string;
  packageId: string;
  key: string;
  date: string;
  timeBasis?: "stated_event" | "estimate";
  trackingNumber?: string | null;
}): typeof shipmentObservation.$inferInsert {
  return {
    shipmentId: parseEntityId("shipment", args.shipmentId),
    sourceCaptureId: args.captureId,
    sourceKey: args.sourceKey,
    sourcePackageId: args.packageId,
    occurrenceKey: `occ-${args.key}`,
    fingerprint: `fp-${args.key}`,
    event: {
      sourceEventKey: `ev-${args.key}`,
      kind: "carrier_possession",
      timeBasis: args.timeBasis ?? "stated_event",
      time: { kind: "date", value: args.date },
      rawStatus: "Synthetic scan",
      location: null,
      carrierId: null,
      carrierName: null,
      trackingNumber: args.trackingNumber ?? null,
    },
    firstSeenAt: new Date("2026-02-02T08:00:00Z"),
    lastSeenAt: new Date("2026-02-02T08:00:00Z"),
  };
}

describe("Wave C2g-1 inline SQL helpers parity against legacy PostgreSQL functions", () => {
  const ctx = withTestDb();

  it("matches all 6 legacy shipment_* SQL functions across edge cases and preserves ShipmentTrackingKey btree plan", async () => {
    expect(await countShipmentTriggersAndFunctions(ctx.db)).toEqual({
      triggers: SHIPMENT_IDENTITY_TRIGGER_NAMES.length,
      functions: SHIPMENT_IDENTITY_FUNCTION_NAMES.length,
    });
    const q = getDb(ctx.db);

    // 1. shipment_event_day parity across timezones, date/local, estimate, malformed & overflow values.
    const eventSamples: Array<{ label: string; event: unknown }> = [
      {
        label: "estimate",
        event: {
          timeBasis: "estimate",
          time: { kind: "date", value: "2026-02-05" },
        },
      },
      {
        label: "instant_before_midnight_la",
        event: {
          timeBasis: "stated_event",
          time: { kind: "instant", value: "2026-02-02T07:59:59Z" },
        },
      },
      {
        label: "instant_at_midnight_la",
        event: {
          timeBasis: "stated_event",
          time: { kind: "instant", value: "2026-02-02T08:00:00Z" },
        },
      },
      {
        label: "instant_dst_summer",
        event: {
          timeBasis: "stated_event",
          time: { kind: "instant", value: "2026-07-02T06:59:59Z" },
        },
      },
      {
        label: "date_valid",
        event: {
          timeBasis: "stated_event",
          time: { kind: "date", value: "2026-02-15" },
        },
      },
      {
        label: "local_with_time",
        event: {
          timeBasis: "stated_event",
          time: { kind: "local", value: "2026-03-10T14:30:00" },
        },
      },
      {
        label: "invalid_instant",
        event: {
          timeBasis: "stated_event",
          time: { kind: "instant", value: "not-a-timestamp" },
        },
      },
      {
        label: "overflow_calendar_date",
        event: {
          timeBasis: "stated_event",
          time: { kind: "date", value: "2026-02-31" },
        },
      },
      {
        label: "bad_date_format",
        event: {
          timeBasis: "stated_event",
          time: { kind: "date", value: "02/15/2026" },
        },
      },
      { label: "empty_obj", event: {} },
      { label: "null_event", event: null },
    ];
    for (const sample of eventSamples) {
      const jsonParam =
        sample.event === null ? null : JSON.stringify(sample.event);
      const res = await q.execute<{
        legacy: string | null;
        inline: string | null;
      }>(sql`
        SELECT
          shipment_event_day(${jsonParam}::jsonb)::text AS legacy,
          (${shipmentEventDaySql(sql`${jsonParam}::jsonb`)})::text AS inline
      `);
      expect(res.rows[0]?.inline, `event sample ${sample.label}`).toBe(
        res.rows[0]?.legacy,
      );
    }

    // 2. shipment_tracking_key parity across USPS 5/9-digit prefixes, whitespace, casing, and NULL.
    const uspsCore = "9400111899223344556677";
    const trackingSamples = [
      ` 42094107 ${uspsCore} `,
      `420941071234${uspsCore}`,
      "1z 999 aa1 0123 4567 84",
      "   ",
      "",
      null,
    ];
    for (const raw of trackingSamples) {
      const res = await q.execute<{
        legacy: string | null;
        inline: string | null;
      }>(sql`
        SELECT
          shipment_tracking_key(${raw}::text) AS legacy,
          ${shipmentTrackingKeySql(sql`${raw}::text`)} AS inline
      `);
      expect(res.rows[0]?.inline, `tracking sample ${String(raw)}`).toBe(
        res.rows[0]?.legacy,
      );
    }

    // 3. shipment_carrier_key parity including 2-hop Entity.mergedIntoId chain.
    const vA = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c1a1",
      "VEN-C2GA",
      "Carrier A",
    );
    const vB = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c1b2",
      "VEN-C2GB",
      "Carrier B",
    );
    const vC = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c1c3",
      "VEN-C2GC",
      "Carrier C",
    );
    // Merge C -> B, then B -> A so C resolves through a 2-hop chain to A.
    await mergeVendors(
      ctx.db,
      {
        keepId: parseShortcodeFor("vendor", "VEN-C2GB"),
        mergeIds: [parseShortcodeFor("vendor", "VEN-C2GC")],
      },
      ctx.actor,
    );
    await mergeVendors(
      ctx.db,
      {
        keepId: parseShortcodeFor("vendor", "VEN-C2GA"),
        mergeIds: [parseShortcodeFor("vendor", "VEN-C2GB")],
      },
      ctx.actor,
    );
    const carrierResults = new Map<string | null, string | null>();
    for (const code of ["VEN-C2GA", "VEN-C2GB", "VEN-C2GC", "VEN-NOPE", null]) {
      const res = await q.execute<{
        legacy: string | null;
        inline: string | null;
      }>(sql`
        SELECT
          shipment_carrier_key(${code}::text) AS legacy,
          ${shipmentCarrierKeySql(sql`${code}::text`)} AS inline
      `);
      expect(res.rows[0]?.inline, `carrier code ${String(code)}`).toBe(
        res.rows[0]?.legacy,
      );
      carrierResults.set(code, res.rows[0]?.inline ?? null);
    }
    expect(carrierResults.get("VEN-C2GC")).toBe(vA);

    // 4. shipment_tracking_refs, shipment_identity_window (Email + SMS fallbacks),
    //    and shipment_identity_candidates parity.
    const vOther = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c1d4",
      "VEN-C2GD",
      "Carrier D",
    );
    const partyId = parseEntityId(
      "ledgerParty",
      "00000000-0000-4000-8000-00000000c1e1",
    );
    const partyKind = entitySchema.enum.ledgerParty;
    await q.execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${partyId}::uuid, ${partyKind}, 'LPY-C2GA')`,
    );
    await q.insert(ledgerParty).values({
      id: partyId,
      shortcode: "LPY-C2GA",
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const emailId = parseEntityId(
      "email",
      "00000000-0000-4000-8000-00000000c1e2",
    );
    const emailKind = entitySchema.enum.email;
    await q.execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${emailId}::uuid, ${emailKind}, 'EML-C2GA')`,
    );
    await q.insert(email).values({
      id: emailId,
      shortcode: "EML-C2GA",
      ledgerPartyId: partyId,
      mailboxId: "c2g-mailbox",
      checksum: "c2g-email-checksum",
      messageId: "<c2g-email@example.test>",
      subject: "Synthetic notice",
      sender: "carrier@example.test",
      receivedAt: new Date("2026-02-02T07:30:00Z"), // 2026-02-01 in America/Los_Angeles
      status: "unsettled",
    });
    const [emailCap] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: `email:${emailId}`,
        checksum: "c2g-email-checksum",
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", "EML-C2GA"),
          checksum: "c2g-email-checksum",
        },
        emailId,
        actorUserId: ctx.actor.userId,
      })
      .returning();
    const [smsCap] = await q
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "sms_message:c2g-sms-1",
        checksum: "c2g-sms-checksum",
        source: {
          kind: "sms_message",
          externalKey: "sms-c2g-1",
          sender: "+15550001111",
          sentAt: { kind: "instant", value: "2026-02-06T07:00:00Z" },
          capturedAt: "2026-02-06T07:05:00Z",
          content: "Synthetic SMS",
        },
        actorUserId: ctx.actor.userId,
      })
      .returning();

    let shipEmailId = "";
    let shipSmsId = "";
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const sEmail = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-C2GE",
        name: "Email fallback shipment",
        carrierId: vB, // merged into vA
        trackingNumber: `42094107${uspsCore}`,
        extraTrackingNumbers: [
          {
            carrierId: parseShortcodeFor("vendor", "VEN-C2GD"),
            carrierName: "Carrier D",
            trackingNumber: "ALT-C2G-1",
          },
        ],
        purpose: "incoming",
      });
      shipEmailId = sEmail.id;
      const pkgEmail = await seedPackage(
        txDb,
        sEmail.id,
        emailCap!.sourceKey,
        "pkg-email",
      );
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: sEmail.id,
          captureId: emailCap!.id,
          sourceKey: emailCap!.sourceKey,
          packageId: pkgEmail.id,
          key: "email-est",
          date: "2026-02-20",
          timeBasis: "estimate",
        }),
      );

      const sSms = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-C2GS",
        name: "SMS fallback shipment",
        carrierId: vC, // 2-hop merged into vA
        trackingNumber: "SMS-C2G-KEY",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      shipSmsId = sSms.id;
      const pkgSms = await seedPackage(
        txDb,
        sSms.id,
        smsCap!.sourceKey,
        "pkg-sms",
      );
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: sSms.id,
          captureId: smsCap!.id,
          sourceKey: smsCap!.sourceKey,
          packageId: pkgSms.id,
          key: "sms-est",
          date: "2026-02-25",
          timeBasis: "estimate",
        }),
      );
    });

    for (const sid of [shipEmailId, shipSmsId]) {
      const refsRes = await q.execute<{ legacy: unknown; inline: unknown }>(sql`
        SELECT
          shipment_tracking_refs(${sid}::uuid) AS legacy,
          ${shipmentTrackingRefsSql(sql`${sid}::uuid`)} AS inline
      `);
      expect(refsRes.rows[0]?.inline).toEqual(refsRes.rows[0]?.legacy);

      const winRes = await q.execute<{
        lFirst: string | null;
        lLast: string | null;
        iFirst: string | null;
        iLast: string | null;
      }>(sql`
        SELECT
          lw.first_day::text AS "lFirst",
          lw.last_day::text AS "lLast",
          iw.first_day::text AS "iFirst",
          iw.last_day::text AS "iLast"
        FROM shipment_identity_window(${sid}::uuid) lw
        CROSS JOIN ${shipmentIdentityWindowSql(sql`${sid}::uuid`)} iw
      `);
      expect(winRes.rows[0]?.iFirst).toBe(winRes.rows[0]?.lFirst);
      expect(winRes.rows[0]?.iLast).toBe(winRes.rows[0]?.lLast);
    }

    // Compare shipmentIdentityCandidatesSql vs shipment_identity_candidates across
    // matching carrier, conflicting carrier, null carrier, 60-day boundary, and 61-day boundary.
    const candidateProbes: Array<{
      refs: Array<{ trackingNumber: string; carrier: string | null }>;
      first: string | null;
      last: string | null;
    }> = [
      {
        refs: [{ trackingNumber: uspsCore, carrier: vA }],
        first: "2026-02-01",
        last: "2026-02-01",
      },
      {
        refs: [{ trackingNumber: uspsCore, carrier: vOther }],
        first: "2026-02-01",
        last: "2026-02-01",
      },
      {
        refs: [{ trackingNumber: "ALT-C2G-1", carrier: vOther }],
        first: "2026-04-02",
        last: "2026-04-02",
      },
      {
        refs: [{ trackingNumber: "ALT-C2G-1", carrier: vOther }],
        first: "2026-04-03",
        last: "2026-04-03",
      },
      {
        refs: [{ trackingNumber: "SMS-C2G-KEY", carrier: null }],
        first: null,
        last: null,
      },
    ];
    for (const probe of candidateProbes) {
      const refsJson = JSON.stringify(probe.refs);
      const [legacy, inline] = await Promise.all([
        q.execute(
          sql`SELECT id, shortcode, purchase_id, first_day::text, last_day::text, carrier_conflict
              FROM shipment_identity_candidates(${refsJson}::jsonb, ${probe.first}::date, ${probe.last}::date)
              ORDER BY id`,
          "objects",
        ),
        q.execute(
          sql`SELECT id, shortcode, purchase_id, first_day::text, last_day::text, carrier_conflict
              FROM ${shipmentIdentityCandidatesSql(sql`${refsJson}::jsonb`, sql`${probe.first}::date`, sql`${probe.last}::date`)} c
              ORDER BY id`,
          "objects",
        ),
      ]);
      expect(inline).toEqual(legacy);
    }

    // Malformed-input error-code parity against legacy DDL:
    // 1. Invalid timezone offset (+16:00) MUST raise 22009 (not silently return NULL) in both.
    const invalidTzEvent = JSON.stringify({
      timeBasis: "stated_event",
      time: { kind: "instant", value: "2026-03-01T12:00:00+16:00" },
    });
    const legacyTzErr = await q
      .execute(sql`SELECT shipment_event_day(${invalidTzEvent}::jsonb)`)
      .then(
        () => null,
        (err: unknown) => findPgError(err)?.code ?? null,
      );
    const inlineTzErr = await q
      .execute(
        sql`SELECT ${shipmentEventDaySql(sql`${invalidTzEvent}::jsonb`)}`,
      )
      .then(
        () => null,
        (err: unknown) => findPgError(err)?.code ?? null,
      );
    expect(legacyTzErr).toBe("22009");
    expect(inlineTzErr).toBe(legacyTzErr);

    // 2. Non-array JSONB passed to shipment_identity_candidates MUST raise 22023 in both.
    for (const badRefs of ["{}", "null"]) {
      const legacyCandErr = await q
        .execute(
          sql`SELECT * FROM shipment_identity_candidates(${badRefs}::jsonb, NULL::date, NULL::date)`,
        )
        .then(
          () => null,
          (err: unknown) => findPgError(err)?.code ?? null,
        );
      const inlineCandErr = await q
        .execute(
          sql`SELECT * FROM ${shipmentIdentityCandidatesSql(sql`${badRefs}::jsonb`, sql`NULL::date`, sql`NULL::date`)} c`,
        )
        .then(
          () => null,
          (err: unknown) => findPgError(err)?.code ?? null,
        );
      expect(legacyCandErr).toBe("22023");
      expect(inlineCandErr).toBe(legacyCandErr);
    }

    // 3. Non-array extraTrackingNumbers on a Shipment row MUST raise 22023 in both shipment_tracking_refs and inline SQL.
    for (const badExtras of ["{}", "null"]) {
      const sentinelRollback = new Error("rollback-bad-extras");
      let legacyRefsErr: string | null = null;
      let inlineRefsErr: string | null = null;
      await expect(
        withTransaction(ctx.db, async (tx) => {
          // Use raw SQL inside a rolled-back savepoint so only the malformed JSONB column is tested.
          await tx.execute(sql`
            UPDATE "Shipment"
            SET "extraTrackingNumbers" = ${badExtras}::jsonb
            WHERE id = ${shipEmailId}::uuid
          `);
          legacyRefsErr = await repositorySavepoint(tx, (sp) =>
            sp.execute(
              sql`SELECT shipment_tracking_refs(${shipEmailId}::uuid)`,
            ),
          ).then(
            () => null,
            (err: unknown) => findPgError(err)?.code ?? null,
          );
          inlineRefsErr = await repositorySavepoint(tx, (sp) =>
            sp.execute(
              sql`SELECT ${shipmentTrackingRefsSql(sql`${shipEmailId}::uuid`)}`,
            ),
          ).then(
            () => null,
            (err: unknown) => findPgError(err)?.code ?? null,
          );
          throw sentinelRollback;
        }),
      ).rejects.toBe(sentinelRollback);
      expect(legacyRefsErr).toBe("22023");
      expect(inlineRefsErr).toBe(legacyRefsErr);
    }

    // 4. Verify the inline candidate query plan uses the ShipmentTrackingKey btree index.
    const explainLines = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const planRes = await tx.execute<{ "QUERY PLAN": string }>(
        sql`EXPLAIN SELECT id, shortcode, purchase_id, first_day, last_day, carrier_conflict
            FROM ${shipmentIdentityCandidatesSql(
              sql`${JSON.stringify([{ trackingNumber: uspsCore, carrier: vA }])}::jsonb`,
              sql`'2026-02-01'::date`,
              sql`'2026-02-01'::date`,
            )} c`,
      );
      return planRes.rows.map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(explainLines).toContain("ShipmentTrackingKey_trackingKey_shipment");
  });
});

describe.each([
  { mode: "C2g-1 (7 triggers & 9 functions active)", dropAll: false },
  { mode: "C2g-2 (all 7 triggers & 9 functions dropped)", dropAll: true },
])("App-owned Shipment identity writer — $mode", ({ dropAll }) => {
  const ctx = withTestDb();

  async function setupMode() {
    if (dropAll) {
      await dropAllShipmentIdentityTriggersAndFunctions(ctx.db);
    }
    expect(await countShipmentTriggersAndFunctions(ctx.db)).toEqual(
      dropAll
        ? { triggers: 0, functions: 0 }
        : {
            triggers: SHIPMENT_IDENTITY_TRIGGER_NAMES.length,
            functions: SHIPMENT_IDENTITY_FUNCTION_NAMES.length,
          },
    );
  }

  it("keeps ShipmentTrackingKey in sync across insert, update, non-identity update, soft-delete, restore, deleteByPolicy, and mergeShipment", async () => {
    await setupMode();
    const q = getDb(ctx.db);
    const cap = await seedPlainCapture(ctx.db, ctx.actor.userId, "sync");
    const uspsCore = "9400111899223344556677";

    let shipId = parseEntityId(
      "shipment",
      "40000000-0000-4000-8000-000000000001",
    );
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const created = await insertShipmentWithIdentity(txDb, {
        id: shipId,
        shortcode: "SHIP-SY01",
        name: "Sync test 1",
        trackingNumber: `42094107${uspsCore}`,
        extraTrackingNumbers: [
          {
            carrierId: null,
            carrierName: null,
            trackingNumber: " extra-key-1 ",
          },
        ],
        purpose: "incoming",
      });
      shipId = created.id;
      const pkg = await seedPackage(txDb, shipId, cap.sourceKey, "pkg-sync-1");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: shipId,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "sync-1",
          date: "2026-02-01",
        }),
      );
    });

    const readKeys = async (id: string) =>
      (
        await q
          .select({ tk: shipmentTrackingKey.trackingKey })
          .from(shipmentTrackingKey)
          .where(
            eq(shipmentTrackingKey.shipmentId, parseEntityId("shipment", id)),
          )
      )
        .map((r) => r.tk)
        .sort();

    expect(await readKeys(shipId)).toEqual([uspsCore, "EXTRA-KEY-1"]);

    // Non-identity update (notes) must not disturb ShipmentTrackingKey OR bump ShipmentIdentityLock.
    const [lockBefore] = await q
      .select({ revision: shipmentIdentityLock.revision })
      .from(shipmentIdentityLock)
      .where(eq(shipmentIdentityLock.key, `tracking:${uspsCore}`));
    await updateShipmentRowWithIdentity(ctx.db, shipId, {
      notes: "Non-identity note edit",
    });
    const [lockAfter] = await q
      .select({ revision: shipmentIdentityLock.revision })
      .from(shipmentIdentityLock)
      .where(eq(shipmentIdentityLock.key, `tracking:${uspsCore}`));
    expect(lockAfter?.revision).toBe(lockBefore?.revision);
    expect(await readKeys(shipId)).toEqual([uspsCore, "EXTRA-KEY-1"]);

    // Identity update swaps extra tracking key cleanly.
    await updateShipmentRowWithIdentity(ctx.db, shipId, {
      extraTrackingNumbers: [
        { carrierId: null, carrierName: null, trackingNumber: "EXTRA-KEY-2" },
      ],
    });
    expect(await readKeys(shipId)).toEqual([uspsCore, "EXTRA-KEY-2"]);

    // Soft-delete clears ShipmentTrackingKey; restore re-indexes it.
    await softDeleteShipmentsWithIdentity(ctx.db, [shipId], new Date());
    expect(await readKeys(shipId)).toEqual([]);

    await restoreShipmentsWithIdentity(ctx.db, [shipId]);
    expect(await readKeys(shipId)).toEqual([uspsCore, "EXTRA-KEY-2"]);

    // deleteByPolicy (generic removal/repo/entity.ts hook) clears ShipmentTrackingKey.
    await deleteByPolicy(ctx.db, {
      entity: "shipment",
      ids: [shipId],
      actor: ctx.actor,
    });
    expect(await readKeys(shipId)).toEqual([]);

    // mergeShipment (finalizeMerge hook) clears donor's ShipmentTrackingKey while keeping survivor's.
    const s1 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("merge-keep", [makePacket("MERGE-KEEP-KEY")]),
      ctx.actor,
    );
    const s2 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("merge-drop", [makePacket("MERGE-DROP-KEY")]),
      ctx.actor,
    );
    const [keepRow] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, s1.shipmentIds[0]!));
    const [dropRow] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, s2.shipmentIds[0]!));
    await mergeShipment(
      ctx.db,
      { sourceId: s2.shipmentIds[0]!, targetId: s1.shipmentIds[0]! },
      ctx.actor,
    );
    expect(await readKeys(dropRow!.id)).toEqual([]);
    expect(await readKeys(keepRow!.id)).toEqual([
      "MERGE-DROP-KEY",
      "MERGE-KEEP-KEY",
    ]);
  });

  it("enforces deferred 60-day window (23514), ±60-day uniqueness (23505), savepoint promote/rollback, and pooled-handle atomicity", async () => {
    await setupMode();
    const q = getDb(ctx.db);
    const cap = await seedPlainCapture(ctx.db, ctx.actor.userId, "period");
    const carrierA = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c2a1",
      "VEN-P2AA",
      "Period Carrier A",
    );
    const carrierB = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c2b2",
      "VEN-P2BB",
      "Period Carrier B",
    );

    // 1. Tracked Shipment without any observations fails at commit with 23514.
    const noObsErr = await withTransactionDatabase(ctx.db, async (txDb) => {
      await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-NOOB",
        name: "No observations",
        trackingNumber: "PERIOD-NO-OBS",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
    }).catch((err: unknown) => err);
    expect(findPgError(noObsErr)).toMatchObject({
      code: "23514",
      constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    });
    expect(isIntegrityViolation(noObsErr)).toBe(true);

    // 2. Tracked Shipment with observations spanning 61 days fails at commit with 23514.
    const wideSpanErr = await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-SPAN",
        name: "Wide span",
        trackingNumber: "PERIOD-WIDE-SPAN",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-wide");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "wide-1",
          date: "2026-02-01",
        }),
      );
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "wide-2",
          date: "2026-04-03", // 61 days later
        }),
      );
    }).catch((err: unknown) => err);
    expect(findPgError(wideSpanErr)).toMatchObject({
      code: "23514",
      constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    });

    // 3. Seed a valid Shipment on carrierA dated 2026-02-01.
    let seedShipId = "";
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-BASE",
        name: "Base shipment",
        carrierId: carrierA,
        trackingNumber: "DUP-PERIOD-KEY",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      seedShipId = s.id;
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-base");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "base-1",
          date: "2026-02-01",
        }),
      );
    });

    // 4. Overlapping duplicate on same carrier within 60 days fails with 23505 naming SHIP-BASE.
    const dupErr = await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-DUP1",
        name: "Dup shipment",
        carrierId: carrierA,
        trackingNumber: "DUP-PERIOD-KEY",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-dup1");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "dup-1",
          date: "2026-04-02", // exactly 60 days later -> conflicts
        }),
      );
    }).catch((err: unknown) => err);
    expect(
      isUniqueViolation(dupErr, SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT),
    ).toBe(true);
    expect(findPgError(dupErr)?.message).toContain("SHIP-BASE");

    // 5. Same tracking number on a conflicting carrier B within 60 days is ALLOWED.
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-CARB",
        name: "Carrier B shipment",
        carrierId: carrierB,
        trackingNumber: "DUP-PERIOD-KEY",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-carb");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "carb-1",
          date: "2026-02-10",
        }),
      );
    });

    // 6. Same carrier A 61 days later is ALLOWED.
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-61D",
        name: "61 days later",
        carrierId: carrierA,
        trackingNumber: "DUP-PERIOD-KEY",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-61d");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "61d-1",
          date: "2026-04-03",
        }),
      );
    });

    // 7. Savepoint rollback discards invalid Shipment; outer tx commits cleanly!
    await withTransaction(ctx.db, async (tx) => {
      await repositorySavepoint(tx, async (sp) => {
        await insertShipmentWithIdentity(sp, {
          shortcode: "SHIP-SP01",
          name: "Rolled back invalid",
          trackingNumber: "SP-INVALID-KEY",
          extraTrackingNumbers: [],
          purpose: "incoming",
        });
        throw new Error("rollback savepoint");
      }).catch(() => {});
      // Outer tx updates notes on seedShipId and commits without hitting SP-INVALID-KEY's 23514.
      await updateShipmentRowWithIdentity(tx, seedShipId, {
        notes: "outer survived savepoint rollback",
      });
    });

    // 8. Savepoint release promotes validation to outer commit (which rejects with 23514).
    const promotedErr = await withTransaction(ctx.db, async (tx) => {
      await repositorySavepoint(tx, async (sp) => {
        await insertShipmentWithIdentity(sp, {
          shortcode: "SHIP-SP02",
          name: "Promoted invalid",
          trackingNumber: "SP-PROMOTED-KEY",
          extraTrackingNumbers: [],
          purpose: "incoming",
        });
      });
    }).catch((err: unknown) => err);
    expect(findPgError(promotedErr)).toMatchObject({
      code: "23514",
      constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    });

    // 9. Pooled-handle (standalone ctx.db) write wraps DML + validation atomically
    //    so a conflict rolls back the write cleanly.
    let secondShipId = "";
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-POOL",
        name: "Pooled test",
        carrierId: carrierA,
        trackingNumber: "UNIQUE-BEFORE-POOL",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      secondShipId = s.id;
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-pool");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "pool-1",
          date: "2026-02-05",
        }),
      );
    });
    const pooledErr = await updateShipmentRowWithIdentity(
      ctx.db,
      secondShipId,
      {
        trackingNumber: "DUP-PERIOD-KEY",
      },
    ).catch((err: unknown) => err);
    expect(
      isUniqueViolation(pooledErr, SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT),
    ).toBe(true);
    const [afterPooled] = await q
      .select({ trackingNumber: shipment.trackingNumber })
      .from(shipment)
      .where(eq(shipment.id, parseEntityId("shipment", secondShipId)));
    expect(afterPooled?.trackingNumber).toBe("UNIQUE-BEFORE-POOL");
  });

  it("enforces per_key lock-set completeness (P0001) and runs end-to-end intake, edit, carrier fill, and integrity audit", async () => {
    await setupMode();
    const q = getDb(ctx.db);

    const s1 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("pk-1", [makePacket("PK-KEY-ONE")]),
      ctx.actor,
    );
    const s2 = await recordShipmentEvidence(
      ctx.db,
      makeCapture("pk-2", [makePacket("PK-KEY-TWO")]),
      ctx.actor,
    );
    const [row1] = await q
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, s1.shipmentIds[0]!));
    const [row2] = await q
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, s2.shipmentIds[0]!));

    // In per_key mode holding only PK-KEY-ONE, adding PK-KEY-MISSING fails with P0001 + DETAIL.
    const missingShipmentKeyErr = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
               pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:PK-KEY-ONE', 0)),
               set_config('cubby.ship_lock_mode', 'per_key', true),
               set_config('cubby.ship_locked_keys', 'PK-KEY-ONE', true)
      `);
      await updateShipmentRowWithIdentity(tx, row1!.id, {
        extraTrackingNumbers: [
          {
            carrierId: null,
            carrierName: null,
            trackingNumber: "PK-KEY-MISSING",
          },
        ],
      });
    }).catch((err: unknown) => err);
    expect(findPgError(missingShipmentKeyErr)).toMatchObject({
      code: "P0001",
      constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
      detail: "PK-KEY-MISSING",
    });

    // Moving an observation from row1 -> row2 while holding only PK-KEY-TWO rejects with P0001 naming PK-KEY-ONE.
    const missingOldObsErr = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
               pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:PK-KEY-TWO', 0)),
               set_config('cubby.ship_lock_mode', 'per_key', true),
               set_config('cubby.ship_locked_keys', 'PK-KEY-TWO', true)
      `);
      await reassignShipmentObservationsByShipmentWithIdentity(
        tx,
        row1!.id,
        row2!.id,
      );
    }).catch((err: unknown) => err);
    expect(findPgError(missingOldObsErr)).toMatchObject({
      code: "P0001",
      constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
      detail: "PK-KEY-ONE",
    });

    // End-to-end editShipmentObservation, applyRecognizedCarriers, and findShipmentFulfillmentAnomalies work with 0 triggers/functions.
    const [obsRow] = await q
      .select({ id: shipmentObservation.id })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, row1!.id));
    await editShipmentObservation(
      ctx.db,
      {
        shipmentId: s1.shipmentIds[0]!,
        observationId: obsRow!.id,
        patch: {
          kind: "in_transit",
          timeBasis: "stated_event",
          time: { kind: "date", value: "2026-02-02" },
          rawStatus: "Edited scan",
        },
      },
      ctx.actor,
    );

    const carrierId = await seedVendorRow(
      ctx.db,
      "00000000-0000-4000-8000-00000000c2f1",
      "VEN-RECG",
      "Recognized Carrier",
    );
    const filled = await applyRecognizedCarriers(
      ctx.db,
      [{ id: row1!.id, carrierId }],
      ctx.actor,
    );
    expect(filled).toBe(1);

    const anomalies = await findShipmentFulfillmentAnomalies(ctx.db, 10);
    expect(anomalies.items).toEqual([]);
    expect(anomalies.count).toBe(0);
  });

  it("serializes REPEATABLE READ concurrent races via ShipmentIdentityLock (new duplicate, soft-deleted restore, and trackingless transition)", async () => {
    await setupMode();
    const q = getDb(ctx.db);
    const cap = await seedPlainCapture(ctx.db, ctx.actor.userId, "rr");

    // 1. Two concurrent REPEATABLE READ transactions inserting the same tracking number:
    //    pre-seed ShipmentIdentityLock row so both snapshots see it; tx1 commits and tx2 aborts with 40001.
    await q.execute(
      sql`INSERT INTO "ShipmentIdentityLock" (key, revision) VALUES ('tracking:RR-C2G-DUP', 1) ON CONFLICT DO NOTHING`,
    );

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let releaseTx1!: () => void;
      let markTx1Snapshotted!: () => void;
      let markTx2Snapshotted!: () => void;
      let markTx1Written!: () => void;
      const tx1PidP = new Promise<number>((resolve) => {
        resolveTx1Pid = resolve;
      });
      const tx2PidP = new Promise<number>((resolve) => {
        resolveTx2Pid = resolve;
      });
      const tx1SnapP = new Promise<void>((resolve) => {
        markTx1Snapshotted = resolve;
      });
      const tx2SnapP = new Promise<void>((resolve) => {
        markTx2Snapshotted = resolve;
      });
      const tx1WrittenP = new Promise<void>((resolve) => {
        markTx1Written = resolve;
      });
      const tx1CommitGate = new Promise<void>((resolve) => {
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
          markTx1Snapshotted();
          await tx2SnapP;

          const s = await insertShipmentWithIdentity(tx, {
            shortcode: "SHIP-RRA1",
            name: "RR 1",
            trackingNumber: "RR-C2G-DUP",
            extraTrackingNumbers: [],
            purpose: "incoming",
          });
          const [pkg] = await tx
            .insert(shipmentSourcePackage)
            .values({
              shipmentId: s.id,
              sourceKey: cap.sourceKey,
              packageKey: "pkg-rr-1",
            })
            .returning();
          await insertShipmentObservationWithIdentity(
            tx,
            makeObservationInsert({
              shipmentId: s.id,
              captureId: cap.id,
              sourceKey: cap.sourceKey,
              packageId: pkg!.id,
              key: "rr-1",
              date: "2026-02-01",
            }),
          );
          markTx1Written();
          await tx1CommitGate;
        },
        { isolationLevel: "repeatable read" },
      );

      const tx2Promise = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx2Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx2Snapshotted();
          await tx1SnapP;
          await tx1WrittenP;

          const s = await insertShipmentWithIdentity(tx, {
            shortcode: "SHIP-RRA2",
            name: "RR 2",
            trackingNumber: "RR-C2G-DUP",
            extraTrackingNumbers: [],
            purpose: "incoming",
          });
          const [pkg] = await tx
            .insert(shipmentSourcePackage)
            .values({
              shipmentId: s.id,
              sourceKey: cap.sourceKey,
              packageKey: "pkg-rr-2",
            })
            .returning();
          await insertShipmentObservationWithIdentity(
            tx,
            makeObservationInsert({
              shipmentId: s.id,
              captureId: cap.id,
              sourceKey: cap.sourceKey,
              packageId: pkg!.id,
              key: "rr-2",
              date: "2026-02-01",
            }),
          );
        },
        { isolationLevel: "repeatable read" },
      ).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          code: findPgError(err)?.code,
        }),
      );

      const [tx1Pid, tx2Pid] = await Promise.all([tx1PidP, tx2PidP]);
      await waitForBlocked(observer, tx1Pid, tx2Pid);
      releaseTx1();

      await tx1Promise;
      const tx2Outcome = await tx2Promise;
      expect(tx2Outcome).toEqual({ ok: false, code: "40001" });
    });

    // 2. Soft-deleted Shipment restore vs ShipmentObservation update under REPEATABLE READ.
    const seededRestore = await recordShipmentEvidence(
      ctx.db,
      makeCapture("rr-restore", [makePacket("RR-RESTORE-KEY")]),
      ctx.actor,
    );
    const [restoreRow] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, seededRestore.shipmentIds[0]!));
    const [restoreObs] = await q
      .select({ id: shipmentObservation.id, event: shipmentObservation.event })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, restoreRow!.id));
    await softDeleteShipmentsWithIdentity(ctx.db, [restoreRow!.id], new Date());
    expect(
      await q
        .select()
        .from(shipmentTrackingKey)
        .where(eq(shipmentTrackingKey.shipmentId, restoreRow!.id)),
    ).toHaveLength(0);

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let releaseTx1!: () => void;
      let markTx1Snap!: () => void;
      let markTx2Snap!: () => void;
      let markTx1Written!: () => void;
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
      const tx1Gate = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      const tx1P = withTransaction(
        ctx.db,
        async (tx) => {
          const pidRes = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`,
          );
          resolveTx1Pid(pidRes.rows[0]!.pid);
          await tx.execute(sql`SELECT 1 FROM "ShipmentIdentityLock" LIMIT 1`);
          markTx1Snap();
          await tx2SnapP;

          await updateShipmentObservationRowWithIdentity(tx, restoreObs!.id, {
            event: {
              ...restoreObs!.event,
              time: { kind: "date", value: "2026-02-03" },
            },
          });
          markTx1Written();
          await tx1Gate;
        },
        { isolationLevel: "repeatable read" },
      );

      const tx2P = withTransaction(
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

          await restoreShipmentsWithIdentity(tx, [restoreRow!.id]);
        },
        { isolationLevel: "repeatable read" },
      ).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          code: findPgError(err)?.code,
        }),
      );

      const [pid1, pid2] = await Promise.all([tx1PidP, tx2PidP]);
      await waitForBlocked(observer, pid1, pid2);
      releaseTx1();

      await tx1P;
      expect(await tx2P).toEqual({ ok: false, code: "40001" });
    });

    // 3. Trackingless -> tracked transition vs ShipmentObservation update under REPEATABLE READ.
    let tlShipId = "";
    let tlObsId = "";
    let tlEvent!: (typeof shipmentObservation.$inferInsert)["event"];
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const s = await insertShipmentWithIdentity(txDb, {
        shortcode: "SHIP-RRTL",
        name: "Trackingless RR",
        trackingNumber: null,
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      tlShipId = s.id;
      const pkg = await seedPackage(txDb, s.id, cap.sourceKey, "pkg-rrtl");
      const createdObs = await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg.id,
          key: "rrtl-1",
          date: "2026-02-01",
        }),
      );
      tlObsId = createdObs.id;
      tlEvent = createdObs.event;
    });

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let releaseTx1!: () => void;
      let markTx1Snap!: () => void;
      let markTx2Snap!: () => void;
      let markTx1Written!: () => void;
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
      const tx1Gate = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      const tx1P = withTransaction(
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
              ...tlEvent,
              time: { kind: "date", value: "2026-02-04" },
            },
          });
          markTx1Written();
          await tx1Gate;
        },
        { isolationLevel: "repeatable read" },
      );

      const tx2P = withTransaction(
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

          await updateShipmentRowWithIdentity(tx, tlShipId, {
            trackingNumber: "TL-NOW-TRACKED",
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

      const [pid1, pid2] = await Promise.all([tx1PidP, tx2PidP]);
      await waitForBlocked(observer, pid1, pid2);
      releaseTx1();

      await tx1P;
      expect(await tx2P).toEqual({ ok: false, code: "40001" });
    });
  });

  it("deduplicates ShipmentIdentityLock revision bumps within one transaction (no double-upsert with C2g-1 trigger)", async () => {
    await setupMode();
    const q = getDb(ctx.db);
    const seeded = await recordShipmentEvidence(
      ctx.db,
      makeCapture("dedup-rev", [makePacket("DEDUP-REV-KEY")]),
      ctx.actor,
    );
    const [row] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, seeded.shipmentIds[0]!));
    const [before] = await q
      .select({ revision: shipmentIdentityLock.revision })
      .from(shipmentIdentityLock)
      .where(eq(shipmentIdentityLock.key, "tracking:DEDUP-REV-KEY"));

    await withTransaction(ctx.db, async (tx) => {
      await updateShipmentRowWithIdentity(tx, row!.id, {
        trackingNumber: "dedup-rev-key",
      });
      await updateShipmentRowWithIdentity(tx, row!.id, {
        trackingNumber: "DEDUP-REV-KEY",
      });
    });

    const [after] = await q
      .select({ revision: shipmentIdentityLock.revision })
      .from(shipmentIdentityLock)
      .where(eq(shipmentIdentityLock.key, "tracking:DEDUP-REV-KEY"));
    // Both updates inside one tx bump revision by exactly 1 (even when the C2g-1 trigger is active!).
    expect(after!.revision).toBe(before!.revision + 1);
  });

  it("preserves mixed-version old-worker shared coarse lock compatibility without 40P01 upgrade deadlock", async () => {
    await setupMode();
    const q = getDb(ctx.db);
    const sA = await recordShipmentEvidence(
      ctx.db,
      makeCapture("compat-a", [makePacket("COMPAT-KEY-A")]),
      ctx.actor,
    );
    const sB = await recordShipmentEvidence(
      ctx.db,
      makeCapture("compat-b", [makePacket("COMPAT-KEY-B")]),
      ctx.actor,
    );
    const [rowA] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, sA.shipmentIds[0]!));
    const [rowB] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, sB.shipmentIds[0]!));

    let markAHeld!: () => void;
    let markBHeld!: () => void;
    const aHeld = new Promise<void>((resolve) => {
      markAHeld = resolve;
    });
    const bHeld = new Promise<void>((resolve) => {
      markBHeld = resolve;
    });

    await Promise.all([
      withTransaction(ctx.db, async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:COMPAT-KEY-A', 0))
        `);
        markAHeld();
        await bHeld;
        await updateShipmentRowWithIdentity(tx, rowA!.id, {
          trackingNumber: "compat-key-a",
        });
      }),
      withTransaction(ctx.db, async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)),
                 pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:COMPAT-KEY-B', 0))
        `);
        markBHeld();
        await aHeld;
        await updateShipmentRowWithIdentity(tx, rowB!.id, {
          trackingNumber: "compat-key-b",
        });
      }),
    ]);

    const updated = await q
      .select({ trackingNumber: shipment.trackingNumber })
      .from(shipment)
      .where(eq(shipment.id, rowA!.id));
    expect(updated[0]?.trackingNumber).toBe("compat-key-a");
  });

  it("uses PostgreSQL tracking-key normalization for Unicode whitespace transitions (AB123 -> AB\\u00A0123 and AB\\uFEFF123) so ShipmentTrackingKey and uniqueness never drift", async () => {
    await setupMode();
    const q = getDb(ctx.db);
    const cap = await seedPlainCapture(ctx.db, ctx.actor.userId, "nbsp");

    // Verify both NBSP (differs from JS \s under C/C.UTF-8 locales) and BOM
    // U+FEFF (stripped by JS \s everywhere, preserved by PostgreSQL POSIX
    // [[:space:]] on every OS/locale).
    const cases: Array<{
      label: string;
      raw: string;
      requireStrictDivergenceFromJs: boolean;
      shipIdHex: string;
      code: string;
      rivalCode: string;
    }> = [
      {
        label: "nbsp",
        raw: "AB\u00A0123",
        requireStrictDivergenceFromJs: false,
        shipIdHex: "60000000-0000-4000-8000-000000000001",
        code: "SHIP-NB01",
        rivalCode: "SHIP-NB02",
      },
      {
        label: "bom",
        raw: "AB\uFEFF123",
        requireStrictDivergenceFromJs: true,
        shipIdHex: "60000000-0000-4000-8000-000000000003",
        code: "SHIP-NB03",
        rivalCode: "SHIP-NB04",
      },
    ];

    for (const tc of cases) {
      expect(shipmentTrackingIdentityNumber(tc.raw)).toBe("AB123");
      const pgKeyRes = await q.execute<{ tk: string }>(
        sql`SELECT ${shipmentTrackingKeySql(sql`${tc.raw}::text`)} AS tk`,
      );
      const expectedPgKey = pgKeyRes.rows[0]!.tk;
      expect(
        !tc.requireStrictDivergenceFromJs ||
          (expectedPgKey === tc.raw && expectedPgKey !== "AB123"),
      ).toBe(true);

      let shipId = parseEntityId("shipment", tc.shipIdHex);
      await withTransactionDatabase(ctx.db, async (txDb) => {
        const created = await insertShipmentWithIdentity(txDb, {
          id: shipId,
          shortcode: tc.code,
          name: `Unicode whitespace ${tc.label}`,
          trackingNumber: "AB123",
          extraTrackingNumbers: [],
          purpose: "incoming",
        });
        shipId = created.id;
        const pkg = await seedPackage(
          txDb,
          shipId,
          cap.sourceKey,
          `pkg-${tc.label}-1`,
        );
        await insertShipmentObservationWithIdentity(
          txDb,
          makeObservationInsert({
            shipmentId: shipId,
            captureId: cap.id,
            sourceKey: cap.sourceKey,
            packageId: pkg.id,
            key: `ws-${tc.label}-1`,
            date: "2026-03-01",
          }),
        );
      });

      await updateShipmentRowWithIdentity(ctx.db, shipId, {
        trackingNumber: tc.raw,
      });

      const syncedKeys = (
        await q
          .select({ trackingKey: shipmentTrackingKey.trackingKey })
          .from(shipmentTrackingKey)
          .where(eq(shipmentTrackingKey.shipmentId, shipId))
      ).map((row) => row.trackingKey);
      expect(syncedKeys).toEqual([expectedPgKey]);

      const overlapErr = await withTransactionDatabase(ctx.db, async (txDb) => {
        const rival = await insertShipmentWithIdentity(txDb, {
          shortcode: tc.rivalCode,
          name: `Unicode whitespace rival ${tc.label}`,
          trackingNumber: tc.raw,
          extraTrackingNumbers: [],
          purpose: "incoming",
        });
        const pkg2 = await seedPackage(
          txDb,
          rival.id,
          cap.sourceKey,
          `pkg-${tc.label}-2`,
        );
        await insertShipmentObservationWithIdentity(
          txDb,
          makeObservationInsert({
            shipmentId: rival.id,
            captureId: cap.id,
            sourceKey: cap.sourceKey,
            packageId: pkg2.id,
            key: `ws-${tc.label}-2`,
            date: "2026-03-05",
          }),
        );
      }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(overlapErr).not.toBeNull();
      expect(findPgError(overlapErr)).toMatchObject({
        code: "23505",
        constraint: SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
      });

      // Soft-delete before the next case so both cases can start from "AB123".
      await softDeleteShipmentsWithIdentity(ctx.db, [shipId], new Date());
    }
  });

  it("acquires the coarse lock before FOR NO KEY UPDATE capture under READ COMMITTED so concurrently committed rows cannot bypass fencing or validation", async () => {
    await setupMode();
    const cap = await seedPlainCapture(ctx.db, ctx.actor.userId, "rc-lock");

    // Seed two Shipments >60 days apart: s1 (empty package source) and s2 (dated 2026-08-01).
    let s1Id = parseEntityId(
      "shipment",
      "70000000-0000-4000-8000-000000000001",
    );
    let s2Id = parseEntityId(
      "shipment",
      "70000000-0000-4000-8000-000000000002",
    );
    let sharedPkgId = "";
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const s1 = await insertShipmentWithIdentity(txDb, {
        id: s1Id,
        shortcode: "SHIP-RC01",
        name: "RC source shipment",
        trackingNumber: null,
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      s1Id = s1.id;
      const pkg1 = await seedPackage(txDb, s1Id, cap.sourceKey, "pkg-rc-1");
      sharedPkgId = pkg1.id;

      const s2 = await insertShipmentWithIdentity(txDb, {
        id: s2Id,
        shortcode: "SHIP-RC02",
        name: "RC destination shipment",
        trackingNumber: "RC-LOCK-KEY",
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      s2Id = s2.id;
      const pkg2 = await seedPackage(txDb, s2Id, cap.sourceKey, "pkg-rc-2");
      await insertShipmentObservationWithIdentity(
        txDb,
        makeObservationInsert({
          shipmentId: s2Id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg2.id,
          key: "rc-s2",
          date: "2026-08-01",
        }),
      );
    });

    await withRawPg(ctx.databaseUrl, async (observer) => {
      let resolveTx1Pid!: (pid: number) => void;
      let resolveTx2Pid!: (pid: number) => void;
      let markTx1Locked!: () => void;
      let releaseTx1!: () => void;
      const tx1PidP = new Promise<number>((resolve) => {
        resolveTx1Pid = resolve;
      });
      const tx2PidP = new Promise<number>((resolve) => {
        resolveTx2Pid = resolve;
      });
      const tx1LockedP = new Promise<void>((resolve) => {
        markTx1Locked = resolve;
      });
      const tx1GateP = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });

      const tx1P = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolveTx1Pid(pidRes.rows[0]!.pid);
        // Hold the coarse advisory lock so tx2 blocks before its FOR NO KEY UPDATE capture.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0)),
                     set_config('cubby.ship_lock_mode', 'exclusive', true)`,
        );
        markTx1Locked();
        await tx1GateP;
        // Commit a brand-new observation matching sharedPkgId whose date (2026-02-01)
        // exceeds the 60-day window of s2 (2026-08-01) if reassigned onto s2!
        await insertShipmentObservationWithIdentity(
          tx,
          makeObservationInsert({
            shipmentId: s1Id,
            captureId: cap.id,
            sourceKey: cap.sourceKey,
            packageId: sharedPkgId,
            key: "rc-late-row",
            date: "2026-02-01",
          }),
        );
      });

      const tx2P = withTransaction(ctx.db, async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );
        resolveTx2Pid(pidRes.rows[0]!.pid);
        await tx1LockedP;
        await reassignShipmentObservationsBySourcePackageWithIdentity(
          tx,
          sharedPkgId,
          s2Id,
        );
      }).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          code: findPgError(err)?.code,
          constraint: findPgError(err)?.constraint,
        }),
      );

      const [pid1, pid2] = await Promise.all([tx1PidP, tx2PidP]);
      await waitForBlocked(observer, pid1, pid2);
      releaseTx1();

      await tx1P;
      expect(await tx2P).toEqual({
        ok: false,
        code: "23514",
        constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
      });
    });
  });

  it("compares per_key held keys verbatim without trimming Unicode whitespace (AB123\\u00A0 vs AB123 and AB123\\uFEFF vs AB123)", async () => {
    await setupMode();
    const cap = await seedPlainCapture(ctx.db, ctx.actor.userId, "exact-key");

    // Holding "AB123\u00A0" or "AB123\uFEFF" MUST NOT satisfy lock key "AB123".
    for (const heldKey of ["AB123\u00A0", "AB123\uFEFF"]) {
      const err = await withTransaction(ctx.db, async (tx) => {
        await tx.execute(
          sql`SELECT set_config('cubby.ship_lock_mode', 'per_key', true),
                     set_config('cubby.ship_locked_keys', ${heldKey}, true)`,
        );
        await insertShipmentWithIdentity(tx, {
          shortcode: "SHIP-EK01",
          name: "Exact held key mismatch",
          trackingNumber: "AB123",
          extraTrackingNumbers: [],
          purpose: "incoming",
        });
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(findPgError(err)).toMatchObject({
        code: "P0001",
        constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
        detail: "AB123",
      });
    }

    // Conversely, holding "AB123" MUST NOT satisfy lock key "AB123\uFEFF",
    // and the missing key detail MUST preserve trailing "\uFEFF" untrimmed.
    const bomKey = "AB123\uFEFF";
    const missingBomErr = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.ship_lock_mode', 'per_key', true),
                   set_config('cubby.ship_locked_keys', 'AB123', true)`,
      );
      await insertShipmentWithIdentity(tx, {
        shortcode: "SHIP-EK02",
        name: "Exact BOM missing key",
        trackingNumber: bomKey,
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(findPgError(missingBomErr)).toMatchObject({
      code: "P0001",
      constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
      detail: bomKey,
    });

    // Holding the exact verbatim key "AB123\uFEFF" succeeds cleanly.
    await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.ship_lock_mode', 'per_key', true),
                   set_config('cubby.ship_locked_keys', ${bomKey}, true)`,
      );
      const created = await insertShipmentWithIdentity(tx, {
        shortcode: "SHIP-EK03",
        name: "Exact BOM held key",
        trackingNumber: bomKey,
        extraTrackingNumbers: [],
        purpose: "incoming",
      });
      const [pkg] = await tx
        .insert(shipmentSourcePackage)
        .values({
          shipmentId: created.id,
          sourceKey: cap.sourceKey,
          packageKey: "pkg-ek-3",
        })
        .returning();
      await insertShipmentObservationWithIdentity(
        tx,
        makeObservationInsert({
          shipmentId: created.id,
          captureId: cap.id,
          sourceKey: cap.sourceKey,
          packageId: pkg!.id,
          key: "ek-3",
          date: "2026-03-10",
        }),
      );
    });
  });

  it("enrolls live trackingless restores in deferred validation so malformed extraTrackingNumbers ({} or null) raise 22023 identically to legacy DDL", async () => {
    await setupMode();
    const q = getDb(ctx.db);

    for (const [idx, badExtras] of (["{}", "null"] as const).entries()) {
      const shipId = parseEntityId(
        "shipment",
        `80000000-0000-4000-8000-00000000000${idx + 1}`,
      );
      await insertShipmentWithIdentity(ctx.db, {
        id: shipId,
        shortcode: `SHIP-MF0${idx + 1}`,
        name: `Malformed restore ${idx + 1}`,
        trackingNumber: null,
        extraTrackingNumbers: [],
        purpose: "incoming",
        deletedAt: new Date("2026-03-01T00:00:00Z"),
      });

      // Corrupt extraTrackingNumbers on the already-soft-deleted row directly so
      // restoring it exercises deferred validation on a trackingless live row.
      await q.execute(sql`
        UPDATE "Shipment"
        SET "extraTrackingNumbers" = ${badExtras}::jsonb
        WHERE id = ${shipId}::uuid
      `);

      const restoreErr = await restoreShipmentsWithIdentity(ctx.db, [
        shipId,
      ]).then(
        () => null,
        (err: unknown) => err,
      );
      expect(findPgError(restoreErr)?.code).toBe("22023");
    }
  });
});
