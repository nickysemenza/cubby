import type { ShipmentUpdateData } from "@cubby/schemas/entity-contracts/shipment";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recoverMailTrackingInputSchema } from "@cubby/schemas/maintenance";
import type {
  RecordShipmentEvidenceInput,
  ShipmentEvidence,
} from "@cubby/schemas/shipment-evidence";
import type { ShipmentExtraTrackingNumberRemovals } from "@cubby/schemas/shipment-fields";
import { testUserId } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { asc, eq, inArray } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { productionOrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  memberImportWorld,
  memberImport,
  mailSource,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  readEmailMailKeys,
  refreshStaleMailKeysPage,
} from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { backfillShopParcelItems } from "~/domains/purchase-import/server/repo/mail-tracking-recovery";
import { readKeyedOrderTargets } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { shipmentTrackingReport } from "~/domains/shipment/server/repo/report-shipment";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import {
  fetchShipmentTrackingLinks,
  registerDiscoveredTrackingLinks,
} from "~/domains/shipment/server/service/tracking-links";
import { intakeShopOrder } from "~/domains/shop/server/operations/order-intake";
import { startShopSync } from "~/domains/shop/server/operations/sync";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import {
  attachShopParcelItems,
  previewShopParcelItems,
} from "~/domains/shop/server/repo/shop-parcel-items";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import {
  auditLog,
  entityExternalId,
  shopOrder,
  shipment,
  qualitySnapshot,
  shipmentItem,
  shipmentObservation,
  shipmentTrackingLink,
  shipmentSourceCapture,
  shipmentSourcePackage,
  vendor,
  expense,
  inventoryEntry,
  email,
  ledgerParty,
  orderMail,
  orderMailEvent,
  sourceOrderObservation,
  purchase,
  user,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { executeEntity } from "~/server/entity-kernel/execute";
import { liveFailingChecks } from "~/server/generic/data-quality/repo/stored";
import { refreshDerivedForWrite } from "~/server/generic/derived/service/refresh";
import { getEntityGraph } from "~/server/generic/entity-graph/repo/entity-graph";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { insertWithShortcode as insertDirect } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

import {
  carrierCaptureEvidence,
  retainedCarrierClaim,
  assessCarrierPacket,
} from "./carrier-evidence";
import { loadCalendarShipmentDates } from "./delivery-state";
import { datedDeliveryEstimate } from "./estimate";
import {
  recordShipmentEvidence,
  associateShipment,
  mergeShipment,
  reassignShipmentEvidence,
  editShipmentObservation,
  editShipmentReferences,
  convergeShipmentsPage,
  prepareShipmentEvidenceCapture,
} from "./evidence";
import { clearPreparedSourceCaptures } from "./evidence-intake";
import { shipmentOperatorReport } from "./report-shipment-operator";
import { readShipmentTimeline } from "./timeline";

const packet = (number = "EXAMPLE-123"): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: number,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Parcel Carrier",
  trackingNumber: number,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: [
    {
      sourceEventKey: "scan-one",
      kind: "carrier_possession",
      timeBasis: "stated_event",
      time: { kind: "instant", value: "2026-06-03T09:00:00Z" },
      rawStatus: "Synthetic pickup",
      location: null,
      carrierId: null,
      carrierName: "Synthetic Parcel Carrier",
      trackingNumber: number,
    },
  ],
});
const capture = (
  key: string,
  shipments = [packet()],
  capturedAt = "2026-06-06T09:00:00Z",
  content = `Synthetic tracking evidence ${key}`,
  url = "https://tracking.example/package",
): RecordShipmentEvidenceInput => ({
  source: {
    kind: "tracking_page",
    url,
    externalKey: key,
    capturedAt,
    content,
  },
  purchaseId: null,
  shipments,
});

describe("Shipment retained evidence", () => {
  const ctx = withTestDb();

  it("retains only one original for concurrent conflicting SMS captures", async () => {
    const submit = (number: string) =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "sms_message",
            sender: "10001",
            externalKey: "one-synthetic-message",
            sentAt: { kind: "instant", value: "2026-06-03T09:05:00Z" },
            capturedAt: "2026-06-06T09:00:00Z",
            content: `Synthetic carrier tracking ${number}`,
          },
          purchaseId: null,
          shipments: [packet(number)],
        },
        ctx.actor,
      );
    const outcomes = await Promise.allSettled([
      submit("1Z0000000000000011"),
      submit("1Z0000000000000022"),
    ]);
    expect(
      outcomes.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.find((result) => result.status === "rejected"),
    ).toMatchObject({
      reason: {
        message: expect.stringContaining("SMS message source changed"),
      },
    });
    expect(
      await getDb(ctx.db).select().from(shipmentSourceCapture),
    ).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
  });
  it.each([
    ["primary", "TEST-1001", true],
    ["handoff", "LAST-2001", true],
    ["grouped", "test-10 01", true],
    ["grouped longer", "TEST-10 019", false],
    ["model grouped", "LAST-20 01", true],
    ["model unseen", "TEST-1001", false],
    ["longer", "TEST-10019", false],
    ["different", "TEST-9000", false],
    ["missing", "", false],
    ["trackingless", "", true],
    ["trackingless sibling", "TEST-9000", false],
    ["model joined date", "TEST-100 1/12", false],
    ["two parcels", "TEST-1001 and TEST-9000", false],
    ["withdrawn", "LAST-2001", false],
    ["reassigned", "TEST-1001", false],
    ["closed", "TEST-1001", false],
    ["model clipped", "TEST-10019", false],
    ["model shared", "TEST-1001", true],
    ["model other", "TEST-9000", false],
    ["model handoff", "LAST-2001", true],
    ["markup other", "TEST-9000", false],
    ["markup estimate without event date", "LAST-2001", false],
  ] as const)(
    "polls a linked parcel only with its own evidence (%s)",
    async (scenario, printed, accepted) => {
      const db = getDb(ctx.db);
      const today = householdLocalDate(new Date());
      const seller = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic shop",
      });
      const order = await insertWithShortcode(ctx.db, "purchase", {
        date: today,
        vendorId: seller.id,
      });
      const other = packet("TEST-9000");
      other.observations[0]!.time = { kind: "date", value: today };
      const second = await recordShipmentEvidence(
        ctx.db,
        {
          ...capture("other", [other], new Date().toISOString()),
          purchaseId: order.shortcode,
        },
        ctx.actor,
      );
      const [sibling] = await db
        .select()
        .from(shipment)
        .where(eq(shipment.shortcode, second.shipmentIds[0]!));
      const seed = packet("TEST-1001");
      seed.extraTrackingNumbers = [
        { trackingNumber: "LAST-2001", carrierId: null, carrierName: null },
      ];
      seed.observations[0]!.time = { kind: "date", value: today };
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          ...capture("seed", [seed], new Date().toISOString()),
          purchaseId: order.shortcode,
        },
        ctx.actor,
      );
      const [target] = await db
        .select()
        .from(shipment)
        .where(eq(shipment.shortcode, shipmentIds[0]!));
      const trackingless = scenario.startsWith("trackingless");
      if (trackingless)
        await db
          .update(shipment)
          .set({ trackingNumber: null, extraTrackingNumbers: [] })
          .where(eq(shipment.id, target!.id));
      await db.insert(shipmentTrackingLink).values({
        shipmentId: target!.id,
        purchaseId: trackingless ? null : order.id,
        portalKind: "narvar",
        url: "https://tracking.example.test/parcel",
        nextCheckAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
      });
      const day =
        today.slice(5, 7) + "/" + today.slice(8) + "/" + today.slice(0, 4);
      const model = scenario.startsWith("model");
      const shared = scenario === "model shared";
      const markup = scenario.startsWith("markup");
      const html = markup
        ? `<script type="application/ld+json">${JSON.stringify({ "@type": "ParcelDelivery", trackingNumber: printed, expectedArrivalUntil: today })}</script><p>Package</p>`
        : model
          ? `<p>Package ${scenario === "model unseen" ? "word ".repeat(3450) : ""}${printed} delivered on ${day} at the front door. This shipment has reached its final destination.</p>${shared ? `<p>TEST-9000 in transit on ${day}</p>` : ""}`
          : `<h1>Delivered</h1><p>Delivered on ${day}</p><p>Tracking ${printed}</p>`;
      const result = await fetchShipmentTrackingLinks(
        ctx.db,
        { shipmentId: target!.shortcode, poll: true },
        ctx.actor,
        {
          fetchResponse: async () => {
            if (scenario === "withdrawn")
              await db
                .update(shipment)
                .set({ extraTrackingNumbers: [] })
                .where(eq(shipment.id, target!.id));
            if (scenario === "closed")
              await db
                .update(shipmentTrackingLink)
                .set({ status: "expired" })
                .where(eq(shipmentTrackingLink.shipmentId, target!.id));
            if (scenario === "reassigned")
              await db
                .update(shipmentTrackingLink)
                .set({ shipmentId: sibling!.id })
                .where(eq(shipmentTrackingLink.shipmentId, target!.id));
            return new Response(
              `<html><body><main>${html}</main></body></html>`,
              { headers: { "content-type": "text/html" } },
            );
          },
          browser: null,
          egress: null,
          modelFallback: model,
          extract: async () => ({
            parcels: [
              {
                trackingNumber:
                  scenario === "model clipped" ||
                  scenario === "model joined date"
                    ? "TEST-1001"
                    : printed.replaceAll(" ", ""),
                status: "delivered",
                statusText: "delivered",
                eventDate: today,
                carrierName: null,
                expectedFrom: null,
                expectedUntil: null,
              },
              ...(shared
                ? [
                    {
                      trackingNumber: "TEST-9000",
                      status: "in_transit" as const,
                      statusText: "in transit",
                      eventDate: today,
                      carrierName: null,
                      expectedFrom: null,
                      expectedUntil: null,
                    },
                  ]
                : []),
            ],
          }),
        },
      );
      const changed = ["withdrawn", "reassigned", "closed"].includes(scenario);
      expect(result.polled).toMatchObject([
        {
          outcome: accepted ? "observed" : changed ? "error" : "no_match",
          insertedObservations: shared ? 2 : accepted ? 1 : 0,
          shipmentIds: shared
            ? [...shipmentIds, ...second.shipmentIds]
            : accepted
              ? shipmentIds
              : [],
        },
      ]);
      const [link] = await db.select().from(shipmentTrackingLink);
      expect(link?.status).toBe(
        scenario === "closed"
          ? "expired"
          : accepted && !shared
            ? "delivered"
            : "active",
      );
      expect(link?.attemptCount).toBe(
        scenario === "closed" || scenario === "reassigned" ? 0 : 1,
      );
      expect(await db.select({ id: shipment.id }).from(shipment)).toHaveLength(
        2,
      );
      expect(
        await db
          .select()
          .from(shipmentObservation)
          .where(eq(shipmentObservation.shipmentId, sibling!.id)),
      ).toHaveLength(shared ? 2 : 1);
      const events = await db
        .select({ event: shipmentObservation.event })
        .from(shipmentObservation)
        .where(eq(shipmentObservation.shipmentId, target!.id));
      expect(
        events
          .filter((r) => r.event.kind !== "carrier_possession")
          .map((r) => r.event.trackingNumber),
      ).toEqual(
        accepted
          ? [trackingless ? null : printed.replaceAll(" ", "").toUpperCase()]
          : [],
      );
    },
  );
  it("holds a scan citing another parcel without losing the valid sibling", async () => {
    const first = packet("LABEL-1001");
    const second = packet("LABEL-2002");
    first.observations[0]!.trackingNumber = second.trackingNumber;
    const result = await recordShipmentEvidence(
      ctx.db,
      capture("mixed-scans", [first, second]),
      ctx.actor,
    );
    expect(result.unresolvedPackages).toMatchObject([
      { sourceShipmentKey: first.sourceShipmentKey },
    ]);
    expect(result.shipmentIds).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(shipment)).toMatchObject([
      { trackingNumber: second.trackingNumber },
    ]);
    expect(await getDb(ctx.db).select().from(shipmentObservation)).toHaveLength(
      1,
    );
  });

  it("checks the incoming scan even when a newer revision stays current", async () => {
    await recordShipmentEvidence(ctx.db, capture("replay"), ctx.actor);
    const older = packet();
    older.observations[0]!.trackingNumber = "OTHER-5005";
    const result = await recordShipmentEvidence(
      ctx.db,
      capture(
        "replay",
        [older],
        "2026-06-05T09:00:00Z",
        "Earlier conflicting scan",
      ),
      ctx.actor,
    );
    expect(result).toMatchObject({
      insertedObservations: 0,
      unresolvedPackages: [{ sourceShipmentKey: older.sourceShipmentKey }],
    });
    expect(await getDb(ctx.db).select().from(shipmentObservation)).toHaveLength(
      1,
    );
  });

  it("keeps a clean new scan alongside a retained revision with a retired number", async () => {
    const original = packet();
    original.extraTrackingNumbers.push({
      trackingNumber: "OLD-8888",
      carrierId: null,
      carrierName: null,
    });
    original.observations[0]!.trackingNumber = "OLD-8888";
    await recordShipmentEvidence(
      ctx.db,
      capture("retired", [original]),
      ctx.actor,
    );
    const [stored] = await getDb(ctx.db).select().from(shipment);
    await getDb(ctx.db)
      .update(shipment)
      .set({ extraTrackingNumbers: [] })
      .where(eq(shipment.id, stored!.id));
    const clean = packet();
    clean.observations.push({
      ...clean.observations[0]!,
      sourceEventKey: "scan-two",
      kind: "delivered",
      rawStatus: "Delivered",
      time: { kind: "instant", value: "2026-06-04T10:00:00Z" },
    });
    const result = await recordShipmentEvidence(
      ctx.db,
      capture(
        "retired",
        [clean],
        "2026-06-05T09:00:00Z",
        "Earlier clean scans",
      ),
      ctx.actor,
    );
    expect(result.unresolvedPackages).toEqual([]);
    expect(
      await getDb(ctx.db).select().from(shipmentObservation),
    ).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          kind: "delivered",
          trackingNumber: clean.trackingNumber,
        }),
      }),
    );
  });

  it("keeps a scan when only the observation carries a tracking number", async () => {
    const parcel = packet("SCAN-7007");
    parcel.trackingNumber = null;
    parcel.sourceShipmentKey = "parcel-seven";
    parcel.distinctPackageEvidence = "Separate parcel seven";
    const result = await recordShipmentEvidence(
      ctx.db,
      capture("scan-only", [parcel]),
      ctx.actor,
    );
    expect(result).toMatchObject({
      insertedObservations: 1,
      unresolvedPackages: [],
    });
    expect(
      await getDb(ctx.db).select().from(shipmentObservation),
    ).toMatchObject([{ event: { trackingNumber: "SCAN-7007" } }]);
  });

  it("accepts a normalized handoff on replay but holds an unrelated later scan", async () => {
    const parcel = packet("LABEL-3003");
    parcel.extraTrackingNumbers.push({
      trackingNumber: "LAST-4004",
      carrierId: null,
      carrierName: null,
    });
    parcel.observations[0]!.trackingNumber = "last-40 04";
    const source = capture("handoff-scan", [parcel]);
    const first = await recordShipmentEvidence(ctx.db, source, ctx.actor);
    expect(first.insertedObservations).toBe(1);
    expect(
      await recordShipmentEvidence(ctx.db, source, ctx.actor),
    ).toMatchObject({
      shipmentIds: first.shipmentIds,
      repeatedObservations: 1,
      insertedObservations: 0,
    });
    const followup = packet("LABEL-3003");
    followup.observations[0]!.trackingNumber = "LAST-4004";
    expect(
      await recordShipmentEvidence(
        ctx.db,
        capture("later-scan", [followup]),
        ctx.actor,
      ),
    ).toMatchObject({
      shipmentIds: first.shipmentIds,
      insertedObservations: 1,
    });
    followup.observations[0]!.trackingNumber = "OTHER-5005";
    expect(
      await recordShipmentEvidence(
        ctx.db,
        capture("wrong-scan", [followup]),
        ctx.actor,
      ),
    ).toMatchObject({
      shipmentIds: [],
      insertedObservations: 0,
      unresolvedPackages: [{ sourceShipmentKey: followup.sourceShipmentKey }],
    });
  });

  it.each([3, 16])("batches carrier edits for %i shipments", async (size) => {
    const carrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic parcel service",
    });
    const rows: Pick<typeof shipment.$inferSelect, "id" | "shortcode">[] = [];
    for (let i = 0; i < size; i++) {
      const trackingNumber = `EXAMPLE-PARCEL-${i}`;
      if (i === 1) {
        const { shipmentIds } = await recordShipmentEvidence(
          ctx.db,
          capture("sample", [packet(trackingNumber)]),
          ctx.actor,
        );
        const [row] = await updateShipmentWhere(
          ctx.db,
          {
            extraTrackingNumbers: [
              {
                trackingNumber,
                carrierId: carrier.shortcode,
                carrierName: null,
              },
            ],
          },
          eq(shipment.shortcode, shipmentIds[0]!),
        );
        rows.push(row!);
      } else
        rows.push(
          await insertWithShortcode(ctx.db, "shipment", {
            name: trackingNumber,
            carrierId: i === 0 ? carrier.id : null,
          }),
        );
    }
    const ids = rows.map((row) => parseShortcodeFor("shipment", row.shortcode));
    const data = { carrierId: carrier.shortcode };
    const subjects = rows.map((row) => `shipment:${row.id}`);
    const snapshot = async (db: typeof ctx.db) => {
      const database = getDb(db);
      return {
        shipments: await database
          .select({
            id: shipment.id,
            carrierId: shipment.carrierId,
            extras: shipment.extraTrackingNumbers,
            seller: shipment.resolvedSellerVendorId,
          })
          .from(shipment)
          .where(inArray(shipment.shortcode, ids))
          .orderBy(shipment.id),
        decisions: await database
          .select({
            subject: decision.subject,
            field: decision.field,
            value: decision.value,
            actorKind: decision.actorKind,
            actorId: decision.actorId,
          })
          .from(decision)
          .where(inArray(decision.subject, subjects))
          .orderBy(decision.subject, decision.field),
        audits: await database
          .select({ id: auditLog.entityId, changes: auditLog.changes })
          .from(auditLog)
          .where(
            inArray(
              auditLog.entityId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(auditLog.entityId, auditLog.createdAt, auditLog.id),
      };
    };
    const before = await snapshot(ctx.db);
    const missing = "SHIP-23456";
    await expectStatementBudget(
      async () => {
        await expect(
          executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
            action: "bulkUpdate",
            entity: "shipment",
            ids: [...ids, missing],
            data,
          }),
        ).rejects.toThrow(missing);
      },
      { statements: 9, parameters: 2 },
    );
    expect(await snapshot(ctx.db)).toEqual(before);

    // Roll back the single saves so the batch starts from exactly the same rows.
    let singles: Awaited<ReturnType<typeof snapshot>> | undefined;
    const rollback = new Error("roll back reference saves");
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        const kernel = buildKernelContext(tx, ctx.actor.userId);
        for (const id of ids)
          await executeEntity(kernel, {
            action: "update",
            entity: "shipment",
            id,
            data,
          });
        singles = await snapshot(tx);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    await expectStatementBudget(
      () =>
        executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
          action: "bulkUpdate",
          entity: "shipment",
          ids,
          data,
        }),
      // Constant O(1) across 3 and 16 shipments (includes the 4 app-owned
      // shipment-identity guard statements replacing the PG triggers and 3
      // O(1) targeted-repair hint statements).
      { statements: 27, parameters: 14 },
    );
    const saved = await snapshot(ctx.db);
    expect(saved).toEqual(singles);
    expect(saved.audits.length - before.audits.length).toBe(size - 1);
    expect(saved.decisions).toHaveLength(size - 1);
    for (const row of saved.shipments) {
      expect(row).toMatchObject({ carrierId: carrier.id, extras: [] });
      expect(
        saved.decisions
          .filter((d) => d.subject === `shipment:${row.id}`)
          .map((d) => d.field),
      ).toEqual(row.id === rows[0]!.id ? [] : ["carrierId"]);
    }
  });

  const setCarrierFixture = async (
    code: string,
    carrierId: (typeof shipment.$inferSelect)["carrierId"],
  ) => {
    await updateShipmentWhere(
      ctx.db,
      { carrierId },
      eq(shipment.shortcode, code),
    );
  };

  const readShipmentVendor = async (ids: string[]) => {
    const { data } = await shipmentScaffold.get(ctx.db, ids, [
      "id",
      "vendorId",
    ]);
    expect(data).toHaveLength(1);
    return data[0]!.vendorId;
  };

  it("corrects source contradictions and preserves replay without assignment receipts", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const wrong = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Courier Alpha",
    });
    const correct = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Courier Beta",
      aliases: ["Synthetic Beta Ground", "Synthetic Tracking Carrier"],
    });
    const original = capture("authority", [
      {
        ...packet("123456789012"),
        sourceShipmentKey: null,
        carrierName: "Synthetic Courier Alpha",
      },
    ]);
    const created = await recordShipmentEvidence(ctx.db, original, ctx.actor);
    const code = created.shipmentIds[0]!;
    const [initial] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, code));
    // A stored carrier guess needs no separate ownership classification.
    const wrongId = (
      await getDb(ctx.db)
        .select()
        .from(vendor)
        .where(eq(vendor.shortcode, wrong.output.id))
    )[0]!.id;
    const correctId = (
      await getDb(ctx.db)
        .select()
        .from(vendor)
        .where(eq(vendor.shortcode, correct.output.id))
    )[0]!.id;
    expect(initial?.carrierId).toBe(wrongId);
    const quote = "Synthetic Tracking Carrier tracking 123456789012";
    const proof = capture(
      "authority-proof",
      [
        {
          ...packet("123456789012"),
          carrierName: "Synthetic Beta Ground",
        },
      ],
      "2026-06-07T09:00:00Z",
      quote,
    );
    const corrected = await recordShipmentEvidence(ctx.db, proof, ctx.actor);
    expect(corrected.shipmentIds).toEqual([code]);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0],
    ).toMatchObject({
      carrierId: correctId,
      extraTrackingNumbers: [],
    });
    const readObservations = () =>
      getDb(ctx.db)
        .select({
          id: shipmentObservation.id,
          fingerprint: shipmentObservation.fingerprint,
          occurrenceKey: shipmentObservation.occurrenceKey,
        })
        .from(shipmentObservation)
        .orderBy(asc(shipmentObservation.id));
    const observations = await readObservations();
    const bindings = await getDb(ctx.db).select().from(shipmentSourcePackage);
    await recordShipmentEvidence(ctx.db, original, ctx.actor);
    expect(await getDb(ctx.db).select().from(shipmentSourcePackage)).toEqual(
      bindings,
    );
    expect(await readObservations()).toEqual(observations);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0],
    ).toMatchObject({ carrierId: correctId, extraTrackingNumbers: [] });
    const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
    const automated = {
      ...kernel,
      actorContext: {
        ...kernel.actorContext,
        runId: parseEntityId("run", crypto.randomUUID()),
      },
    };
    await expect(
      executeEntity(automated, {
        action: "update",
        entity: "shipment",
        id: code,
        data: { carrierId: correct.output.id },
      }),
    ).rejects.toThrow(/interactive member/);
    await expect(
      executeEntity(
        {
          ...kernel,
          actorContext: { ...kernel.actorContext, channel: "system" },
        },
        {
          action: "update",
          entity: "shipment",
          id: code,
          data: { carrierId: correct.output.id },
        },
      ),
    ).rejects.toThrow(/interactive member/);
    await executeEntity(kernel, {
      action: "update",
      entity: "shipment",
      id: code,
      data: { purpose: "incoming" },
    });
    await executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
      action: "update",
      entity: "shipment",
      id: code,
      data: { carrierId: correct.output.id },
    });
    await executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
      action: "bulkUpdate",
      entity: "shipment",
      ids: [code],
      data: { carrierId: null, purpose: "outgoing" },
    });
    const refreshed = await recordShipmentEvidence(ctx.db, proof, ctx.actor);
    expect(refreshed.unresolvedPackages).toEqual([]);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0],
    ).toMatchObject({ carrierId: null, purpose: "outgoing" });
  });

  it("corrects historical carrier values while holding source conflicts and identity collisions", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const alpha = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Alpha Carrier",
    });
    const beta = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Beta Carrier",
    });
    const carriers = await getDb(ctx.db).select().from(vendor);
    const alphaId = carriers.find(
      (row) => row.shortcode === alpha.output.id,
    )!.id;
    const betaId = carriers.find((row) => row.shortcode === beta.output.id)!.id;
    const quote = "Synthetic Beta Carrier tracking EXAMPLE-PROOF";
    const claim = {
      trackingNumber: "EXAMPLE-PROOF",
      carrierName: "Synthetic Beta Carrier",
      role: "carrier",
      service: null,
      evidence: { kind: "statement", quote },
    } satisfies NonNullable<ShipmentEvidence["carrierClaims"]>[number];
    expect(
      retainedCarrierClaim(
        claim,
        "Synthetic Beta Carrier tracking EXAMPLE-PROOF-LONGER",
      ),
    ).toBe(false);
    expect(
      retainedCarrierClaim({ ...claim, role: "intermediary" }, quote),
    ).toBe(false);
    const unknown = await recordShipmentEvidence(
      ctx.db,
      capture("unknown-authority", [packet("EXAMPLE-PROOF")]),
      ctx.actor,
    );
    const code = unknown.shipmentIds[0]!;
    await updateShipmentWhere(
      ctx.db,
      { carrierId: alphaId },
      eq(shipment.shortcode, code),
    );
    const proof = capture(
      "unknown-proof",
      [{ ...packet("EXAMPLE-PROOF"), carrierClaims: [claim] }],
      "2026-06-07T09:00:00Z",
      quote,
    );
    expect(
      (await recordShipmentEvidence(ctx.db, proof, ctx.actor))
        .unresolvedPackages,
    ).toEqual([]);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0],
    ).toMatchObject({ carrierId: betaId });
    await recordShipmentEvidence(ctx.db, proof, ctx.actor);
    await setCarrierFixture(code, alphaId);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0]?.carrierId,
    ).toBe(alphaId);
    const other = await recordShipmentEvidence(
      ctx.db,
      capture("collision-peer", [packet("EXAMPLE-PEER")]),
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      { carrierId: betaId, trackingNumber: "EXAMPLE-PROOF" },
      eq(shipment.shortcode, other.shipmentIds[0]!),
    );
    const collision = await recordShipmentEvidence(
      ctx.db,
      { ...proof, shipments: [{ ...proof.shipments[0]!, shipmentId: code }] },
      ctx.actor,
    );
    expect(collision.unresolvedPackages[0]?.reason).toMatch(/collid|Multiple/);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0]?.carrierId,
    ).toBe(alphaId);
    await expect(
      executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
        action: "update",
        entity: "shipment",
        id: code,
        data: { carrierId: beta.output.id, purpose: "outgoing" },
      }),
    ).rejects.toMatchObject({
      cause: {
        message: expect.stringMatching(/Shipment tracking identity conflicts/),
      },
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code))
      )[0],
    ).toMatchObject({ carrierId: alphaId, purpose: "incoming" });
    const fieldQuote =
      "Carrier: Synthetic Alpha Carrier tracking EXAMPLE-FIELD";
    expect(
      (
        await assessCarrierPacket(
          ctx.db,
          { trackingNumber: "EXAMPLE-FIELD", extraTrackingNumbers: [] },
          { texts: [fieldQuote], links: [] },
        )
      ).primary.carrier?.code,
    ).toBe(alpha.output.id);
    const conflictQuote = "Synthetic Alpha Carrier tracking EXAMPLE-CONFLICT";
    const conflicting = capture(
      "conflicting-explicit",
      [
        {
          ...packet("EXAMPLE-CONFLICT"),
          carrierClaims: [
            {
              ...claim,
              trackingNumber: "EXAMPLE-CONFLICT",
              carrierName: "Synthetic Alpha Carrier",
              evidence: { kind: "label", quote: conflictQuote },
            },
            {
              ...claim,
              trackingNumber: "EXAMPLE-CONFLICT",
              evidence: {
                kind: "statement",
                quote:
                  "Carrier: Synthetic Beta Carrier tracking EXAMPLE-CONFLICT",
              },
            },
          ],
        },
        {
          ...packet("EXAMPLE-OLDER-PACKAGE"),
          observations: packet("EXAMPLE-OLDER-PACKAGE").observations.map(
            (event) => ({
              ...event,
              time: { kind: "instant", value: "2025-06-03T09:00:00Z" },
            }),
          ),
        },
      ],
      "2026-06-07T09:00:00Z",
      conflictQuote +
        "\nCarrier: Synthetic Beta Carrier tracking EXAMPLE-CONFLICT",
    );
    const held = await recordShipmentEvidence(ctx.db, conflicting, ctx.actor);
    expect(held.shipmentIds).toHaveLength(1);
    expect(held.unresolvedPackages).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(3);
    const laterSingleClaim = await recordShipmentEvidence(
      ctx.db,
      capture(
        "conflict-followup",
        [
          {
            ...conflicting.shipments[0]!,
            carrierClaims: [conflicting.shipments[0]!.carrierClaims![0]!],
          },
        ],
        "2026-06-08T09:00:00Z",
        conflictQuote,
      ),
      ctx.actor,
    );
    expect(laterSingleClaim.shipmentIds).toEqual([]);
    expect(laterSingleClaim.unresolvedPackages).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(3);
    const constructed = capture(
      "constructed",
      [packet("EXAMPLE-URL")],
      "2026-06-07T09:00:00Z",
      "Synthetic URL-only evidence",
      "https://www.fedex.com/fedextrack/?trknbr=EXAMPLE-URL",
    );
    const urlResult = await recordShipmentEvidence(
      ctx.db,
      constructed,
      ctx.actor,
    );
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, urlResult.shipmentIds[0]!))
      )[0]?.carrierId,
    ).toBeNull();
  });

  it.each([
    ["Orders <orders@store.example>", "Your order shipped", true],
    ["member@store.example", "Your order shipped", true],
    ["arrivals@store.example", "Package arrived", true],
    ["orders@store.example", "Carrier update", false],
    ["orders@store.example", "Your shipping label is ready", false],
    ["learned@store.example", "No accepted receipt", false],
    ["learned@store.example", "Accepted receipt", true],
    ["orders@store.example", "Competing receipt", false],
    ["orders@store.example", "Different tracking number", false],
    ["shipping@store.example", "Order key match without tracking", true],
    ["shipping@store.example", "Multi-order mismatch without tracking", false],
    ["shipping@store.example", "Trackingless and orderless notice", true],
    ["excluded@store.example", "Your order shipped", false],
    ['"Store" <shipping@store.example>', "Items shipped", true],
    ["shipping@store.example.test", "Items shipped", false],
  ] as const)(
    "resolves merchant evidence independently of order and carrier for %s %s",
    async (sender, subject, match) => {
      const world = await memberImportWorld(ctx.db, ctx.actor);
      const merchant = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Store",
        website: "https://store.example",
        orderEmailSenders: [
          "orders@store.example",
          "member@store.example",
          "shipping@store.example",
          "arrivals@store.example",
          "learned@store.example",
          "excluded@store.example",
        ],
        orderEmailSenderPolicies: {
          "orders@store.example": "confirmed",
          "shipping@store.example": "confirmed",
          "arrivals@store.example": "confirmed",
          "learned@store.example": "learned",
          "excluded@store.example": "excluded",
        },
      });
      if (subject === "Accepted receipt" || subject === "Competing receipt") {
        const receipt = await retainedMailFixture(ctx.db, {
          ledgerPartyId: world.party.id,
          messageId: "earlier-receipt",
          sender,
          checksum: await sha256Hex("earlier-receipt"),
        });
        const seller = subject === "Accepted receipt" ? merchant : world.vendor;
        await memberImport(ctx.db, ctx.actor, {
          key: "earlier-receipt",
          orders: [
            {
              stableOrderId: "earlier-receipt",
              vendorId: parseShortcodeFor("vendor", seller.shortcode),
              source: mailSource(receipt),
              extraction: {
                status: "ready",
                candidate: {
                  orderId: "PREVIOUS-123",
                  orderedAt: "2026-01-01T12:00:00Z",
                  merchant: seller.name,
                  currency: "USD",
                  printedGrandTotal: 10,
                  lines: [
                    {
                      title: "Synthetic item",
                      amount: 10,
                      quantity: 1,
                      lineKind: "principal",
                    },
                  ],
                  payments: [],
                  allShipmentsDelivered: true,
                },
              },
            },
          ],
        });
      }
      const noTrackingInBody =
        subject === "Different tracking number" ||
        subject === "Order key match without tracking" ||
        subject === "Multi-order mismatch without tracking";
      const isTrackingless = subject === "Trackingless and orderless notice";
      const messageId = "synthetic-multi-order";
      const checksum = await sha256Hex(messageId);
      await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        messageId,
        sender,
        subject,
        checksum,
        bodyText: noTrackingInBody
          ? "Tracking OTHER-PACKAGE."
          : isTrackingless
            ? "Your synthetic order is on the way."
            : "Orders 000-0000001-0000001 and 000-0000002-0000002 shipped. Tracking EXAMPLE-MULTI.",
      });
      if (subject === "Order key match without tracking") {
        await getDb(ctx.db)
          .update(email)
          .set({ orderKeys: ["SYN-ORDER-MATCH"], mailKeysChecksum: checksum })
          .where(eq(email.messageId, messageId));
      } else if (subject === "Multi-order mismatch without tracking") {
        await getDb(ctx.db)
          .update(email)
          .set({
            orderKeys: ["SYN-ORDER-A", "SYN-ORDER-B"],
            mailKeysChecksum: checksum,
          })
          .where(eq(email.messageId, messageId));
      }
      const [message] = await getDb(ctx.db)
        .select()
        .from(email)
        .where(eq(email.messageId, messageId));
      const submittedPacket: ShipmentEvidence = isTrackingless
        ? {
            ...packet("EXAMPLE-MULTI"),
            trackingNumber: null,
            sourceShipmentKey: "synthetic-trackingless",
            distinctPackageEvidence: "synthetic-trackingless-package",
            observations: [
              {
                ...packet("EXAMPLE-MULTI").observations[0]!,
                trackingNumber: null,
              },
            ],
          }
        : packet("EXAMPLE-MULTI");
      const result = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", message!.shortcode),
            checksum,
          },
          purchaseId: null,
          shipments: [submittedPacket],
        },
        ctx.actor,
      );
      if (subject === "Order key match without tracking") {
        await updateShipmentWhere(
          ctx.db,
          { orderId: "SYN-ORDER-MATCH" },
          eq(shipment.shortcode, result.shipmentIds[0]!),
        );
      } else if (subject === "Multi-order mismatch without tracking") {
        await updateShipmentWhere(
          ctx.db,
          { orderId: "SYN-ORDER-OTHER" },
          eq(shipment.shortcode, result.shipmentIds[0]!),
        );
      }
      if (subject === "Carrier update")
        await setCarrierFixture(result.shipmentIds[0]!, merchant.id);
      const read = await shipmentScaffold.get(ctx.db, result.shipmentIds, [
        "id",
        "vendorId",
        "vendorName",
        "purchaseId",
        "carrierId",
      ]);
      const missing = await shipmentScaffold.read(ctx.db, {
        filters: { vendorIdPresenceFilter: "none" },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        projection: ["id"],
      });
      expect(missing.data.map((row) => row.id)).toEqual(
        match ? [] : result.shipmentIds,
      );
      const facet = await shipmentScaffold.countBy(ctx.db, {}, "vendorId");
      expect(
        facet?.kind === "values" &&
          facet.options.some(
            (option) =>
              option.value === merchant.shortcode && option.count === 1,
          ),
      ).toBe(match);
      const listed = await shipmentScaffold.read(ctx.db, {
        filters: {
          vendorId: [merchant.shortcode],
          groupBy: [{ key: "vendorId" }],
        },
        sorts: [{ orderBy: "vendorId", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 10 },
        projection: ["id", "vendorId", "vendorName"],
      });
      expect(listed.data.map((row) => row.id)).toEqual(
        match ? result.shipmentIds : [],
      );
      expect(read.data).toMatchObject([
        {
          vendorId: match ? merchant.shortcode : null,
          vendorName: match ? merchant.name : null,
          purchaseId: null,
          carrierId: subject === "Carrier update" ? merchant.shortcode : null,
        },
      ]);
    },
  );

  it("resolves tracking_page host matching a unique non-carrier Vendor website", async () => {
    const merchant = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Store",
      website: "https://store.example",
    });
    const recordPage = async (url: string, tracking: string) =>
      (
        await recordShipmentEvidence(
          ctx.db,
          {
            source: {
              kind: "tracking_page",
              url,
              externalKey: `page-${tracking}`,
              capturedAt: "2026-06-06T09:00:00Z",
              content: `Synthetic tracking details for ${tracking}.`,
            },
            purchaseId: null,
            shipments: [packet(tracking)],
          },
          ctx.actor,
        )
      ).shipmentIds;
    const uniqueIds = await recordPage(
      "https://www.store.example/track/pkg",
      "EXAMPLE-PAGE-1",
    );
    expect(await readShipmentVendor(uniqueIds)).toBe(merchant.shortcode);

    // Competing Vendor with the same host drops unique-host attribution.
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Competing Store",
      website: "https://www.store.example/shop",
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await readShipmentVendor(uniqueIds)).toBeNull();

    // Carrier Vendor website never resolves as seller.
    const carrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Carrier",
      website: "https://carrier.example",
    });
    const carrierIds = await recordPage(
      "https://carrier.example/track/pkg",
      "EXAMPLE-PAGE-2",
    );
    await setCarrierFixture(carrierIds[0]!, carrier.id);
    expect(await readShipmentVendor(carrierIds)).toBeNull();
  });

  // An early shipping notice keeps its order number; the Purchase that later
  // holds that order holds the Shipment, while a second candidate holds it back.
  it("records an Email's order number and links the Shipment once one Purchase holds that order", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-early-notice",
      checksum: "c".repeat(64),
      content: {
        snippet: null,
        bodyText: "Order SYN-SHIP-9 shipped. Tracking EXAMPLE-EARLY.",
        bodyHtml: null,
      },
    });
    const [message] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.messageId, "synthetic-early-notice"));
    const recorded = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", message!.shortcode),
          checksum: "c".repeat(64),
        },
        purchaseId: null,
        shipments: [packet("EXAMPLE-EARLY")],
      },
      ctx.actor,
    );
    const read = async () =>
      (
        await getDb(ctx.db)
          .select({
            orderId: shipment.orderId,
            purchaseId: shipment.purchaseId,
          })
          .from(shipment)
          .where(eq(shipment.shortcode, recorded.shipmentIds[0]!))
      )[0];
    expect(await read()).toEqual({ orderId: "SYN-SHIP-9", purchaseId: null });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic early merchant",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "#syn-ship-9",
    });
    await insertWithShortcode(ctx.db, "purchase", {
      vendorId: (
        await insertWithShortcode(ctx.db, "vendor", { name: "Synthetic other" })
      ).id,
      orderId: "SYN-SHIP-9",
    });
    // Order numbers are unique only per Vendor: a notice naming no Vendor never links.
    await convergeShipmentsPage(ctx.db, null);
    expect(await read()).toMatchObject({ purchaseId: null });
    await getDb(ctx.db)
      .update(orderMail)
      .set({ vendorId: seller.id })
      .where(eq(orderMail.id, message!.orderMailId!));
    await convergeShipmentsPage(ctx.db, null);
    expect(await read()).toEqual({
      orderId: "SYN-SHIP-9",
      purchaseId: order.id,
    });
  });

  it.each([
    "exact",
    "superseded label",
    "superseded rival",
    "repeated label",
    "replaced label",
    "receipt after replacement",
    "different label",
    "other carrier",
    "carrier conflict",
    "text only",
    "incoming packet",
    "scan only",
    "direction conflict",
    "unowned bill",
    "two bills",
    "confirmed incoming",
    "merchant conflict",
    "label receipt",
  ])(
    "matches a tracking mirror to an exported postal label (%s)",
    async (scenario) => {
      const world = await memberImportWorld(ctx.db, ctx.actor, {
        vendor: {
          name: "Synthetic postage",
          website: "https://postage.example",
        },
      });
      const number =
        scenario === "other carrier"
          ? "1Z999AA10123456784"
          : "9400111899223856928499";
      const carrier = scenario === "other carrier" ? "UPS" : "USPS";
      const label = packet(
        scenario === "different label" ? "9400111899223856928400" : number,
      );
      label.carrierName = scenario === "carrier conflict" ? "UPS" : carrier;
      label.purpose = scenario === "incoming packet" ? "incoming" : "outgoing";
      label.observations[0]!.kind =
        scenario === "scan only" ? "carrier_possession" : "label_created";
      label.observations[0]!.carrierName = label.carrierName;
      label.observations[0]!.rawStatus = "Synthetic printed postage";
      const sync = await startShopSync(
        ctx.db,
        ctx.actor,
        world.party.id,
        "incremental",
      );
      const mapped = await mapShopOrder(
        {
          id: "synthetic-postal-label",
          fulfillment: {
            events: [
              {
                type: "in_transit",
                tracking_number: number,
                carrier,
                occurred_at: "2026-06-03T12:00:00Z",
              },
            ],
          },
        },
        true,
      );
      await intakeShopOrder(ctx.db, ctx.actor, world.party.id, sync, mapped);
      const bill = async (
        orderId: string,
        prior?: Pick<typeof purchase.$inferSelect, "id" | "orderId">,
      ) => {
        const order =
          prior ??
          (await insertWithShortcode(ctx.db, "purchase", {
            vendorId: world.vendor.id,
            purchaserOverrideId:
              scenario === "unowned bill" ? null : world.party.id,
            orderId,
            date: "2026-06-08",
          }));
        const billHash = await sha256Hex(
          prior ? orderId + "-revision" : orderId,
        );
        await getDb(ctx.db)
          .insert(sourceOrderObservation)
          .values({
            ledgerPartyId: world.party.id,
            purchaseId: order.id,
            vendorId: world.vendor.id,
            orderKey:
              prior && scenario !== "repeated label"
                ? orderId + "-revision"
                : orderId,
            createdAt: new Date(prior ? "2026-06-09" : "2026-06-08"),
            sourceKind: "vendor_export",
            sourceExternalKey: orderId,
            checksum: billHash,
            contentFingerprint: billHash,
            productBindings: [],
            extraction: {
              status: "ready",
              candidate: {
                orderId,
                orderedAt: "2026-06-08T12:00:00Z",
                merchant: "Synthetic postage",
                currency: "USD",
                printedGrandTotal: 10,
                lines: [
                  {
                    title:
                      scenario === "text only"
                        ? "USPS shipping label " + number
                        : "Parcel postage",
                    amount: 10,
                    lineKind: "shipping",
                    costType: "services",
                  },
                ],
                shipments:
                  scenario === "text only" ||
                  (prior &&
                    scenario !== "repeated label" &&
                    scenario !== "replaced label")
                    ? []
                    : scenario === "direction conflict"
                      ? [label, { ...label, purpose: "incoming" }]
                      : [label],
                payments: [],
                allShipmentsDelivered: true,
              },
            },
          });
        return order;
      };
      const order = await bill("SYN-100");
      if (scenario === "repeated label") await bill("SYN-100", order);
      if (
        [
          "superseded label",
          "superseded rival",
          "replaced label",
          "receipt after replacement",
        ].includes(scenario)
      ) {
        if (scenario === "superseded rival") await bill("SYN-101");
        const db = getDb(ctx.db);
        const [original] = await db
          .select({ id: sourceOrderObservation.id })
          .from(sourceOrderObservation)
          .where(eq(sourceOrderObservation.purchaseId, order.id));
        await bill("SYN-100", order);
        const replacement = (
          await db
            .select({ id: sourceOrderObservation.id })
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.orderKey, "SYN-100-revision"))
        )[0]!;
        const field = "source-head:vendor_export:SYN-100";
        await db.insert(decision).values({
          subject: "order:vendor:" + world.vendor.id + ":SYN100",
          channel: "assignment",
          slot: field,
          field,
          actorKind: "system",
          kind: "set",
          value: {
            observationId: replacement.id,
            supersedes: [original!.id],
          },
          at: new Date("2026-06-09"),
        });
      }
      if (scenario === "confirmed incoming")
        await updateShipmentWhere(
          ctx.db,
          { purpose: "incoming" },
          eq(shipment.trackingNumber, number),
          ctx.actor,
        );
      if (
        scenario === "merchant conflict" ||
        scenario === "label receipt" ||
        scenario === "receipt after replacement"
      ) {
        const purchase =
          scenario !== "merchant conflict"
            ? order
            : await insertWithShortcode(ctx.db, "purchase", {
                vendorId: world.vendor.id,
                purchaserOverrideId: world.party.id,
                orderId: "OTHER-123",
              });
        const original = await retainedMailFixture(ctx.db, {
          ledgerPartyId: world.party.id,
          messageId: "conflicting-merchant",
          checksum: "f".repeat(64),
          receivedAt: new Date("2026-06-03T12:00:00Z"),
          bodyText: "Tracking number: " + number,
        });
        await readEmailMailKeys(ctx.db, original);
        const [event] = await getDb(ctx.db)
          .insert(orderMailEvent)
          .values({
            orderMailId: original.id,
            event: "shipped",
            sourceKey: purchase.orderId!,
            orderId: purchase.orderId!,
          })
          .returning();
        await publishEmailLinkDecision(ctx.db, {
          eventId: event!.id,
          purchaseId: purchase.id,
          decision: "linked",
          evidenceChecksum: original.rawChecksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: null,
        });
      }
      if (scenario === "two bills") await bill("SYN-101");
      await convergeShipmentsPage(ctx.db, null);
      await convergeShipmentsPage(ctx.db, null);
      const [row] = await getDb(ctx.db).select().from(shipment);
      const matched =
        scenario === "exact" ||
        scenario === "repeated label" ||
        scenario === "replaced label" ||
        scenario === "label receipt" ||
        scenario === "other carrier";
      expect(row?.purchaseId).toBe(
        matched || scenario === "receipt after replacement" ? order.id : null,
      );
      expect(row?.purpose).toBe(matched ? "outgoing" : "incoming");
    },
  );

  it.each([
    "never keyed",
    "old index",
    "expired",
    "ordinary read",
    "generic subject",
    "wrapper failure",
    "merchant failure",
  ])("recovers tracking during maintenance (%s)", async (scenario) => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const original = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-tracker",
      receivedAt: scenario === "expired" ? new Date("2020-01-01") : new Date(),
      checksum: "d".repeat(64),
      subject:
        scenario === "generic subject" ? "Thanks" : "Order S1234567 shipped",
      sender:
        scenario === "generic subject"
          ? "store@example.test"
          : "Store <support@sendcutsend.com>",
      content: {
        snippet: null,
        bodyText: "Order S1234567 shipped",
        bodyHtml: `<a href="http://url4400.sendcutsend.com/ls/click?upn=${"x".repeat(1550)}">VIEW MY ORDER</a>`,
      },
    });
    if (scenario === "ordinary read") await readEmailMailKeys(ctx.db, original);
    if (scenario === "old index" || scenario === "generic subject")
      await getDb(ctx.db)
        .update(email)
        .set({
          trackingKeys: [],
          orderKeys: [],
          mailKeysChecksum: original.rawChecksum,
        })
        .where(eq(email.orderMailId, original.id));
    const read = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(email)
          .where(eq(email.orderMailId, original.id))
      )[0]!;
    const calls: string[] = [];
    const failedCalls: string[] = [];
    if (scenario === "wrapper failure" || scenario === "merchant failure") {
      await refreshStaleMailKeysPage(ctx.db, null, (db, input) =>
        registerDiscoveredTrackingLinks(db, input, {
          egress: null,
          fetcher: async (url) => {
            failedCalls.push(String(url));
            if (scenario === "wrapper failure") throw new Error("Offline");
            if (String(url).startsWith("https://app.sendcutsend.com/"))
              return new Response(null, { status: 503 });
            return new Response(null, {
              status: 302,
              headers: {
                location:
                  "https://app.sendcutsend.com/public#/tracker?code=syntheticSecret0000",
              },
            });
          },
        }),
      );
    }
    const expectedFailedSubstrings =
      scenario === "merchant failure"
        ? ["url4400.sendcutsend.com", "app.sendcutsend.com"]
        : scenario === "wrapper failure"
          ? ["url4400.sendcutsend.com"]
          : [];
    expect(failedCalls).toEqual(
      expect.arrayContaining(
        expectedFailedSubstrings.map((part) => expect.stringContaining(part)),
      ),
    );
    expect(failedCalls.length).toBeGreaterThanOrEqual(
      expectedFailedSubstrings.length,
    );
    expect((await read()).structuredSignals?.trackingLinksChecked).not.toBe(
      true,
    );
    const page = await refreshStaleMailKeysPage(ctx.db, null, (db, input) =>
      registerDiscoveredTrackingLinks(db, input, {
        egress: null,
        fetcher: async (url) => {
          calls.push(String(url));
          return calls.length === 1
            ? new Response(null, {
                status: 302,
                headers: {
                  location:
                    "https://app.sendcutsend.com/public#/tracker?code=syntheticSecret0000",
                },
              })
            : Response.json({
                data: {
                  reference_number: "S1234567",
                  shipments: [
                    { service: "ups", tracking_number: "1Z999AA10123456789" },
                  ],
                },
              });
        },
      }),
    );
    expect(page.refreshed).toBe(1);
    expect(calls).toHaveLength(
      scenario === "expired" ? 0 : scenario === "generic subject" ? 1 : 2,
    );
    expect(calls.every((url) => url.startsWith("https://"))).toBe(true);
    expect(JSON.stringify((await read()).structuredSignals)).not.toContain(
      "syntheticSecret",
    );
    const indexed = await read();
    expect(indexed.trackingKeys).toEqual([]);
    expect(indexed.structuredSignals?.resolvedTracking).toEqual(
      scenario === "expired" || scenario === "generic subject"
        ? undefined
        : [
            {
              order: "S1234567",
              carrier: "UPS",
              number: "1Z999AA10123456789",
            },
          ],
    );
    expect((await refreshStaleMailKeysPage(ctx.db, null)).refreshed).toBe(0);
  });

  it.each([
    "carrier first",
    "tracking page",
    "shop tracking",
    "shop same buyer",
    "shop after merchant",
    "shop carrier",
    "carrier api",
    "legacy carrier notice",
    "without retained original",
    "merchant first",
    "late merchant capture",
    "sms",
    "resolved tracker",
    "wrong tracker order",
    "stale keys",
    "outside period",
    "return",
    "two purchases",
    "reused tracking",
    "weak order",
    "shop merchant",
    "competing merchant",
  ])(
    "converges only strong household parcel evidence (%s)",
    async (scenario) => {
      const number = "1Z999AA10123456789";
      const noticeOwner = await memberImportWorld(ctx.db, ctx.actor);
      const buyerUserId = testUserId("synthetic-parcel-buyer");
      await getDb(ctx.db).insert(user).values({
        id: buyerUserId,
        name: "Synthetic parcel buyer",
        email: "parcel-buyer@example.test",
        emailVerified: true,
      });
      const buyerActor = { ...ctx.actor, userId: buyerUserId };
      const buyer = await memberImportWorld(ctx.db, buyerActor, {
        vendor: {
          name: "Synthetic parcel merchant",
          website: "https://merchant.example",
        },
      });
      const notice = await retainedMailFixture(ctx.db, {
        ledgerPartyId: noticeOwner.party.id,
        messageId: "synthetic-household-carrier",
        checksum: "d".repeat(64),
        sender: "UPS My Choice <mcinfo@ups.com>",
        subject: "UPS package shipped",
        bodyText: `Tracking number: ${number}. Order SYN-BOX-ONE.`,
        receivedAt: new Date("2026-06-03T15:00:00Z"),
      });
      await readEmailMailKeys(ctx.db, notice);
      const [noticeEmail] = await getDb(ctx.db)
        .select()
        .from(email)
        .where(eq(email.orderMailId, notice.id));
      const readNotice = () =>
        recordShipmentEvidence(
          ctx.db,
          {
            source:
              scenario === "sms"
                ? {
                    kind: "sms_message",
                    externalKey: "synthetic-address-notice",
                    sender: "UPS",
                    sentAt: { kind: "date", value: "2026-06-03" },
                    capturedAt: "2026-06-04T00:00:00Z",
                    content: `Tracking number: ${number}`,
                  }
                : {
                    kind: "email",
                    emailId: parseShortcodeFor("email", noticeEmail!.shortcode),
                    checksum: notice.rawChecksum,
                  },
            purchaseId: null,
            shipments: [
              {
                ...packet(number),
                carrierName: "UPS",
                purpose: scenario === "return" ? "return" : "unknown",
                observations: packet(number).observations.map(
                  (observation) => ({
                    ...observation,
                    carrierName: "UPS",
                  }),
                ),
              },
            ],
          },
          ctx.actor,
        );
      const bindMerchant = async (suffix: string) => {
        const orderId = `SYN-BOX-${suffix}`;
        const order = await insertWithShortcode(ctx.db, "purchase", {
          vendorId: buyer.vendor.id,
          purchaserOverrideId:
            scenario === "shop same buyer"
              ? noticeOwner.party.id
              : buyer.party.id,
          orderId,
        });
        const original = await retainedMailFixture(ctx.db, {
          ledgerPartyId:
            scenario === "shop same buyer"
              ? noticeOwner.party.id
              : buyer.party.id,
          messageId: `synthetic-merchant-${suffix}`,
          sender: "orders@merchant.example",
          subject: `Order ${orderId} shipped`,
          receivedAt: new Date(
            scenario === "outside period"
              ? "2026-09-03T15:00:00Z"
              : scenario === "reused tracking"
                ? "2026-07-14T15:00:00Z"
                : "2026-06-05T15:00:00Z",
          ),
          bodyText: `Order ${orderId} shipped. Tracking number: ${number}.`,
          checksum: "e".repeat(64),
        });
        await readEmailMailKeys(ctx.db, original);
        const [message] = await getDb(ctx.db)
          .select()
          .from(email)
          .where(eq(email.orderMailId, original.id));
        if (scenario === "without retained original") {
          await getDb(ctx.db)
            .update(email)
            .set({ orderMailId: null })
            .where(eq(email.id, message!.id));
          await getDb(ctx.db)
            .insert(sourceOrderObservation)
            .values({
              emailId: message!.id,
              ledgerPartyId: buyer.party.id,
              purchaseId: order.id,
              vendorId: buyer.vendor.id,
              orderKey: orderId,
              sourceKind: "mail_message",
              sourceExternalKey: `gmail:${original.mailboxId}:${original.messageId}`,
              checksum: original.rawChecksum,
              contentFingerprint: original.rawChecksum,
              productBindings: [],
              extraction: {
                status: "unreadable",
                detail: "Synthetic accepted order evidence",
              },
            });
        } else if (scenario !== "weak order") {
          const [event] = await getDb(ctx.db)
            .insert(orderMailEvent)
            .values({
              orderMailId: original.id,
              event: "shipped",
              sourceKey: orderId,
              orderId,
            })
            .returning();
          await publishEmailLinkDecision(ctx.db, {
            eventId: event!.id,
            purchaseId: order.id,
            decision: "linked",
            evidenceChecksum: original.rawChecksum,
            decidedByUserId: buyerUserId,
            proposedBy: null,
          });
        }
        if (
          scenario === "resolved tracker" ||
          scenario === "wrong tracker order"
        ) {
          await getDb(ctx.db)
            .update(email)
            .set({
              trackingKeys: [],
              structuredSignals: {
                ...message!.structuredSignals!,
                resolvedTracking: [
                  {
                    number,
                    carrier: "UPS",
                    order:
                      scenario === "resolved tracker" ? orderId : "SYN-OTHER",
                  },
                ],
              },
            })
            .where(eq(email.id, message!.id));
        }
        if (scenario === "stale keys")
          await getDb(ctx.db)
            .update(email)
            .set({ mailKeysChecksum: null })
            .where(eq(email.id, message!.id));
        return {
          order,
          record: () =>
            recordShipmentEvidence(
              ctx.db,
              {
                source: {
                  kind: "email",
                  emailId: parseShortcodeFor("email", message!.shortcode),
                  checksum: original.rawChecksum,
                },
                purchaseId: parseShortcodeFor("purchase", order.shortcode),
                shipments: [
                  {
                    ...packet(number),
                    carrierName: "UPS",
                    observations: packet(number).observations.map(
                      (observation) => ({ ...observation, carrierName: "UPS" }),
                    ),
                  },
                ],
              },
              buyerActor,
            ),
        };
      };
      const firstNotice =
        scenario === "merchant first" || scenario === "shop tracking"
          ? null
          : await readNotice();
      if (scenario === "reused tracking") {
        const reused = packet("1Z999AA10123456790");
        reused.observations = reused.observations.map((observation) => ({
          ...observation,
          time: { kind: "date", value: "2026-08-24" },
        }));
        const later = await recordShipmentEvidence(
          ctx.db,
          capture("synthetic-reused-number", [reused], "2026-08-25T00:00:00Z"),
          ctx.actor,
        );
        await updateShipmentWhere(
          ctx.db,
          { trackingNumber: number },
          eq(shipment.shortcode, later.shipmentIds[0]!),
        );
      }
      if (scenario === "legacy carrier notice")
        await getDb(ctx.db)
          .update(email)
          .set({ structuredSignals: null, mailKeysChecksum: null })
          .where(eq(email.id, noticeEmail!.id));
      let extraShipmentIds: string[] | null = null;
      if (scenario === "tracking page" || scenario === "carrier api") {
        const parcel = packet(number);
        parcel.carrierName = "UPS";
        parcel.observations[0]!.carrierName = "UPS";
        const page = capture("parcel-page", [parcel]);
        if (scenario === "carrier api")
          page.source = {
            kind: "carrier_api",
            provider: "parcel",
            externalAccountKey: "test-parcel",
            carrierCode: "ups",
            trackingNumber: number,
            capturedAt: "2026-06-06T09:00:00Z",
            content: number,
          };
        const extra = await recordShipmentEvidence(ctx.db, page, ctx.actor);
        extraShipmentIds = extra.shipmentIds;
      }
      expect(extraShipmentIds).toEqual(
        scenario === "tracking page" || scenario === "carrier api"
          ? firstNotice?.shipmentIds
          : null,
      );
      const shopCapture = async () => {
        const sync = await startShopSync(
          ctx.db,
          ctx.actor,
          noticeOwner.party.id,
          "incremental",
        );
        const merchantMail = scenario === "shop merchant";
        const standalone = !merchantMail && scenario !== "shop carrier";
        const mapped = await mapShopOrder(
          {
            id: "synthetic-shop-package",
            ...(standalone
              ? {}
              : {
                  source: "email",
                  seller: { name: merchantMail ? "Synthetic store" : "UPS" },
                  line_items: [],
                }),
            fulfillment: {
              events: [
                {
                  type: "in_transit",
                  tracking_number: number,
                  carrier: "UPS",
                  occurred_at: "2026-06-03T12:00:00Z",
                },
              ],
            },
          },
          standalone,
        );
        await intakeShopOrder(
          ctx.db,
          ctx.actor,
          noticeOwner.party.id,
          sync,
          mapped,
        );
      };
      if (scenario.startsWith("shop ") && scenario !== "shop after merchant")
        await shopCapture();
      if (scenario === "competing merchant") {
        const other = await retainedMailFixture(ctx.db, {
          ledgerPartyId: noticeOwner.party.id,
          messageId: "direct-merchant",
          sender: "orders@another.example",
          subject: "Your order has shipped",
          bodyText: `Tracking number: ${number}`,
          checksum: "a".repeat(64),
          receivedAt: new Date("2026-06-04T15:00:00Z"),
        });
        await readEmailMailKeys(ctx.db, other);
      }
      const merchant = await bindMerchant("ONE");
      if (scenario === "two purchases") await bindMerchant("TWO");
      const merchantCapture =
        scenario === "merchant first" ||
        scenario === "late merchant capture" ||
        scenario === "shop after merchant"
          ? await merchant.record()
          : null;
      if (scenario === "shop after merchant") await shopCapture();
      await convergeShipmentsPage(ctx.db, null);
      const beforeAlertPurchaseId =
        scenario === "shop tracking"
          ? ((
              await getDb(ctx.db)
                .select({ purchaseId: shipment.purchaseId })
                .from(shipment)
            )[0]?.purchaseId ?? null)
          : null;
      expect(beforeAlertPurchaseId).toBe(
        scenario === "shop tracking" ? merchant.order.id : null,
      );
      const noticeCapture = firstNotice ?? (await readNotice());
      expect(noticeCapture.unresolvedPackages).toEqual([]);
      expect(noticeCapture.shipmentIds).toHaveLength(1);
      expect(merchantCapture?.shipmentIds ?? null).toEqual(
        merchantCapture ? noticeCapture.shipmentIds : null,
      );

      await convergeShipmentsPage(ctx.db, null);
      await convergeShipmentsPage(ctx.db, null);
      const [stored] = await getDb(ctx.db)
        .select()
        .from(shipment)
        .where(eq(shipment.shortcode, noticeCapture.shipmentIds[0]!));
      const match = [
        "resolved tracker",
        "carrier first",
        "tracking page",
        "shop tracking",
        "shop same buyer",
        "shop after merchant",
        "shop carrier",
        "carrier api",
        "legacy carrier notice",
        "without retained original",
        "merchant first",
        "late merchant capture",
        "sms",
      ].includes(scenario);
      expect(stored?.purchaseId).toBe(match ? merchant.order.id : null);
      expect(
        await getDb(ctx.db)
          .select({ linked: shopOrder.linkedPurchaseId })
          .from(shopOrder),
      ).toEqual(
        scenario.startsWith("shop ")
          ? [
              {
                linked:
                  scenario === "shop same buyer" ? merchant.order.id : null,
              },
            ]
          : [],
      );
      expect((await readNotice()).insertedObservations).toBe(0);
      const merchantReplayInserted = merchantCapture
        ? (await merchant.record()).insertedObservations
        : null;
      expect(merchantReplayInserted).toBe(merchantCapture ? 0 : null);
      expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(
        scenario === "reused tracking" ? 2 : 1,
      );
    },
  );

  it("requires a current single-order confirmation from the provider owner before displaying a seller", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Store",
      website: "https://store.example",
      orderEmailSenders: ["orders@store.example", "excluded@store.example"],
      orderEmailSenderPolicies: {
        "orders@store.example": "confirmed",
        "excluded@store.example": "excluded",
      },
    });
    const orderId = "SYN-ORDER-0001";
    const result = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "carrier_api",
          provider: "parcel",
          externalAccountKey: `parcel:${world.party.id}`,
          carrierCode: "ups",
          trackingNumber: orderId,
          capturedAt: "2026-06-04T00:00:00Z",
          content: orderId,
        },
        purchaseId: null,
        shipments: [packet(orderId)],
      },
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      { orderId },
      eq(shipment.shortcode, result.shipmentIds[0]!),
    );
    const read = async () =>
      (
        await shipmentScaffold.get(ctx.db, result.shipmentIds, [
          "id",
          "vendorId",
          "purchaseId",
        ])
      ).data[0];
    expect(await read()).toMatchObject({ vendorId: null });
    const messageId = "synthetic-order-confirmation";
    const checksum = await sha256Hex(messageId);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId,
      checksum,
      sender: '"Synthetic Store" <orders@store.example>',
      bodyText: orderId,
    });
    const keys = async (orderKeys: string[], mailKeysChecksum = checksum) => {
      await getDb(ctx.db)
        .update(email)
        .set({ orderKeys, mailKeysChecksum })
        .where(eq(email.messageId, messageId));
      await drainFixtureDerivedWrites(ctx.db);
      return read();
    };
    expect(await keys([orderId], "a".repeat(64))).toMatchObject({
      vendorId: null,
    });
    expect(await keys([orderId, "SYN-ORDER-0002"])).toMatchObject({
      vendorId: null,
    });
    expect(await keys([orderId])).toMatchObject({
      vendorId: seller.shortcode,
      purchaseId: null,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other member",
      kind: "member",
    });
    await getDb(ctx.db)
      .update(email)
      .set({ ledgerPartyId: other.id })
      .where(eq(email.messageId, messageId));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: null });

    // Verify unlisted sender and excluded sender receipts do not resolve.
    await getDb(ctx.db)
      .update(email)
      .set({ orderKeys: [], mailKeysChecksum: checksum })
      .where(eq(email.messageId, messageId));
    for (const [candidateId, candidateSender] of [
      ["synthetic-order-unlisted", '"Unlisted" <unlisted@store.example>'],
      ["synthetic-order-excluded", '"Excluded" <excluded@store.example>'],
    ] as const) {
      const candidateChecksum = await sha256Hex(candidateId);
      await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        messageId: candidateId,
        checksum: candidateChecksum,
        sender: candidateSender,
        bodyText: orderId,
      });
      await getDb(ctx.db)
        .update(email)
        .set({ orderKeys: [orderId], mailKeysChecksum: candidateChecksum })
        .where(eq(email.messageId, candidateId));
      await drainFixtureDerivedWrites(ctx.db);
      expect(await read()).toMatchObject({ vendorId: null });
      await getDb(ctx.db)
        .update(email)
        .set({ orderKeys: [], mailKeysChecksum: candidateChecksum })
        .where(eq(email.messageId, candidateId));
    }

    // Restore owner on the confirmed receipt and verify competing receipt and short orderId.
    await getDb(ctx.db)
      .update(email)
      .set({
        ledgerPartyId: world.party.id,
        orderKeys: [orderId],
        mailKeysChecksum: checksum,
      })
      .where(eq(email.messageId, messageId));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: seller.shortcode });

    await insertWithShortcode(ctx.db, "vendor", {
      name: "Second Synthetic Store",
      orderEmailSenders: ["orders@second.example"],
      orderEmailSenderPolicies: { "orders@second.example": "confirmed" },
    });
    const competingId = "synthetic-order-competing";
    const competingChecksum = await sha256Hex(competingId);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: competingId,
      checksum: competingChecksum,
      sender: "orders@second.example",
      bodyText: orderId,
    });
    await getDb(ctx.db)
      .update(email)
      .set({ orderKeys: [orderId], mailKeysChecksum: competingChecksum })
      .where(eq(email.messageId, competingId));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: null });

    // Clean up competing receipt and verify orderId shorter than 8 never matches.
    await getDb(ctx.db)
      .update(email)
      .set({ orderKeys: [], mailKeysChecksum: competingChecksum })
      .where(eq(email.messageId, competingId));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: seller.shortcode });
    await getDb(ctx.db)
      .update(email)
      .set({ orderKeys: ["SYN-001"], mailKeysChecksum: checksum })
      .where(eq(email.messageId, messageId));
    await updateShipmentWhere(
      ctx.db,
      { orderId: "SYN-001" },
      eq(shipment.shortcode, result.shipmentIds[0]!),
    );
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: null });
  });

  // No format proves this number, so its mail is first keyed with it as an order.
  it.each([
    ["Order #SYN-2001 shipped. Tracking number: SYNPARCEL0042", ["SYN-2001"]],
    [
      "Order #SYN-2001 and order #SYN-2002 shipped. Tracking number: SYNPARCEL0042",
      ["SYN-2001", "SYN-2002"],
    ],
    // The mail's only number stays.
    ["Tracking number: SYNPARCEL0042", ["SYNPARCEL0042"]],
  ])(
    "keeps a recorded parcel's number out of the orders of: %s",
    async (bodyText, orderKeys) => {
      const world = await memberImportWorld(ctx.db, ctx.actor);
      const checksum = "a".repeat(64);
      const original = await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        messageId: "synthetic-parcel-number",
        checksum,
        bodyText,
      });
      const keyed = await readEmailMailKeys(ctx.db, original);
      expect(keyed.orderKeys).toContain("SYNPARCEL0042");
      const stored = () =>
        getDb(ctx.db)
          .select()
          .from(email)
          .where(eq(email.orderMailId, original.id))
          .then(([row]) => row!);
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", (await stored()).shortcode),
            checksum,
          },
          purchaseId: null,
          shipments: [packet("SYNPARCEL0042")],
        },
        ctx.actor,
      );
      expect((await stored()).orderKeys).toEqual(orderKeys);
      const [parcel] = await getDb(ctx.db)
        .select({ orderId: shipment.orderId })
        .from(shipment)
        .where(eq(shipment.shortcode, shipmentIds[0]!));
      expect(parcel?.orderId).toBe(
        orderKeys.length === 1 ? orderKeys[0] : null,
      );
    },
  );

  it("resolves non-order-sender relay emails via order corroboration and learned mentions", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const store = await insertWithShortcode(ctx.db, "vendor", {
      name: "Store",
      website: "https://store.example",
      orderEmailSenders: ["orders@store.example"],
      orderEmailSenderPolicies: { "orders@store.example": "confirmed" },
    });
    const recordRelay = async (
      messageId: string,
      subject: string,
      bodyText: string,
      tracking: string,
      purchaseId?: typeof store.id | null,
      orderKeys?: string[],
      orderId?: string,
    ) => {
      const checksum = await sha256Hex(messageId);
      await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        messageId,
        checksum,
        sender: "relay@tracker.example",
        subject,
        bodyText,
      });
      if (orderKeys) {
        await getDb(ctx.db)
          .update(email)
          .set({ orderKeys, mailKeysChecksum: checksum })
          .where(eq(email.messageId, messageId));
      }
      const [message] = await getDb(ctx.db)
        .select()
        .from(email)
        .where(eq(email.messageId, messageId));
      const purchase = purchaseId
        ? await insertWithShortcode(ctx.db, "purchase", {
            vendorId: purchaseId,
          })
        : null;
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", message!.shortcode),
            checksum,
          },
          purchaseId: purchase
            ? parseShortcodeFor("purchase", purchase.shortcode)
            : null,
          shipments: [packet(tracking)],
        },
        ctx.actor,
      );
      if (orderId) {
        await updateShipmentWhere(
          ctx.db,
          { orderId },
          eq(shipment.shortcode, shipmentIds[0]!),
        );
      }
      return shipmentIds;
    };
    // R3: relay email with an order ref resolves once single-order receipt exists.
    const corroboratedIds = await recordRelay(
      "relay-order-ref",
      "Tracking update",
      "Parcel update RELAY-ORDER-01 for SYN-RELAY-0001.",
      "RELAY-ORDER-01",
      null,
      ["SYN-RELAY-0001"],
      "SYN-RELAY-0001",
    );
    expect(await readShipmentVendor(corroboratedIds)).toBeNull();
    const receiptId = "relay-order-receipt";
    const receiptChecksum = await sha256Hex(receiptId);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: receiptId,
      checksum: receiptChecksum,
      sender: "orders@store.example",
      bodyText: "Order SYN-RELAY-0001 confirmed.",
    });
    await getDb(ctx.db)
      .update(email)
      .set({
        orderKeys: ["SYN-RELAY-0001"],
        mailKeysChecksum: receiptChecksum,
      })
      .where(eq(email.messageId, receiptId));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await readShipmentVendor(corroboratedIds)).toBe(store.shortcode);

    // R4b: learned mention resolves unlinked relay email, while carrier token blocks it.
    await recordRelay(
      "relay-learn-1",
      "Tracker update of Store order",
      "Tracking RELAY-LEARN-01.",
      "RELAY-LEARN-01",
      store.id,
    );
    const learnedIds = await recordRelay(
      "relay-target",
      "Tracker update of Store order",
      "Tracking RELAY-TARGET-01.",
      "RELAY-TARGET-01",
    );
    expect(await readShipmentVendor(learnedIds)).toBeNull();
    await recordRelay(
      "relay-learn-2",
      "Tracker update of Store order",
      "Tracking RELAY-LEARN-02.",
      "RELAY-LEARN-02",
      store.id,
    );
    await drainFixtureDerivedWrites(ctx.db);
    expect(await readShipmentVendor(learnedIds)).toBe(store.shortcode);

    const carrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "Store Shipping",
    });
    const blockedIds = await recordRelay(
      "relay-carrier-blocked",
      "Update via Store Shipping",
      "Tracking RELAY-CARRIER-01.",
      "RELAY-CARRIER-01",
    );
    await setCarrierFixture(blockedIds[0]!, carrier.id);
    expect(await readShipmentVendor(blockedIds)).toBeNull();
  });

  it("learns tracking-specific retail SMS labels from independent purchases and drops disputed labels", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example",
      website: "https://www.example.test/",
    });
    const record = async (
      number: string,
      vendorId?: typeof seller.id,
      tracking = number,
      sender = "10001",
      label = "Example.test",
    ) => {
      const purchase = vendorId
        ? await insertWithShortcode(ctx.db, "purchase", { vendorId })
        : null;
      const result = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "sms_export",
            sender,
            externalKey: number,
            fileName: "example.txt",
            sentAt: { kind: "instant", value: "2026-06-03T09:05:00Z" },
            capturedAt: "2026-06-06T09:00:00Z",
            content: `Notice: A package from ${label} was delivered. tracker.example/t/${tracking}/en_US`,
          },
          purchaseId: purchase
            ? parseShortcodeFor("purchase", purchase.shortcode)
            : null,
          shipments: [packet(number)],
        },
        ctx.actor,
      );
      return result.shipmentIds;
    };
    const ids = await record("100000000001");
    const read = async (codes = ids) =>
      (
        await shipmentScaffold.get(ctx.db, codes, [
          "id",
          "vendorId",
          "purchaseId",
        ])
      ).data[0];
    await record("100000000002", seller.id);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: null });
    await record("100000000003", seller.id);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({
      vendorId: seller.shortcode,
      purchaseId: null,
    });
    expect(
      await read(await record("100000000004", undefined, "100000000005")),
    ).toMatchObject({ vendorId: null });
    expect(
      await read(await record("100000000006", undefined, undefined, "unknown")),
    ).toMatchObject({ vendorId: null });
    const multiPacketResult = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "sms_export",
          sender: "10001",
          externalKey: "100000000007-multi",
          fileName: "example.txt",
          sentAt: { kind: "instant", value: "2026-06-03T09:05:00Z" },
          capturedAt: "2026-06-06T09:00:00Z",
          content:
            "Notice: A package from Example.test was delivered. tracker.example/t/100000000007/en_US tracker.example/t/100000000008/en_US",
        },
        purchaseId: null,
        shipments: [packet("100000000007"), packet("100000000008")],
      },
      ctx.actor,
    );
    const multiRows = (
      await shipmentScaffold.get(ctx.db, multiPacketResult.shipmentIds, [
        "id",
        "vendorId",
      ])
    ).data;
    expect(multiRows).toHaveLength(2);
    expect(multiRows).toEqual([
      expect.objectContaining({ vendorId: null }),
      expect.objectContaining({ vendorId: null }),
    ]);

    // Nested-name case: "Example" vs "Example Outlet" both learned -> longest match wins.
    const outlet = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example Outlet",
      website: "https://www.outlet.example.test/",
    });
    await record(
      "100000000010",
      outlet.id,
      "100000000010",
      "10001",
      "Example Outlet",
    );
    await record(
      "100000000011",
      outlet.id,
      "100000000011",
      "10001",
      "Example Outlet",
    );
    expect(
      await read(
        await record(
          "100000000012",
          undefined,
          "100000000012",
          "10001",
          "Example Outlet",
        ),
      ),
    ).toMatchObject({ vendorId: outlet.shortcode, purchaseId: null });
    expect(await read(await record("100000000013"))).toMatchObject({
      vendorId: seller.shortcode,
      purchaseId: null,
    });

    // Seller matching the Shipment's carrierId resolves to null.
    const selfCarrier = await insertWithShortcode(ctx.db, "vendor", {
      name: "Self Carrier",
      website: "https://selfcarrier.example.test/",
    });
    await record(
      "100000000014",
      selfCarrier.id,
      "100000000014",
      "10001",
      "Self Carrier",
    );
    await record(
      "100000000015",
      selfCarrier.id,
      "100000000015",
      "10001",
      "Self Carrier",
    );
    const selfIds = await record(
      "100000000016",
      undefined,
      "100000000016",
      "10001",
      "Self Carrier",
    );
    expect(await read(selfIds)).toMatchObject({
      vendorId: selfCarrier.shortcode,
    });
    await setCarrierFixture(selfIds[0]!, selfCarrier.id);
    expect(await read(selfIds)).toMatchObject({ vendorId: null });

    // Dispute drops the learned token.
    await record(
      "100000000009",
      (await insertWithShortcode(ctx.db, "vendor", { name: "Other" })).id,
    );
    await drainFixtureDerivedWrites(ctx.db);
    expect(await read()).toMatchObject({ vendorId: null });
  });

  it("retains an exported SMS, replays without duplicates and refuses changed message evidence", async () => {
    const input = {
      source: {
        kind: "sms_export",
        externalKey: "synthetic-thread:message-one",
        fileName: "synthetic-carrier.txt",
        sender: "Synthetic Parcel Carrier",
        sentAt: {
          kind: "local",
          value: "2026-06-03T09:05:00",
          timezone: "America/Los_Angeles",
        },
        capturedAt: "2026-06-06T09:00:00Z",
        content: "Synthetic Parcel Carrier: EXAMPLE-123 picked up.",
      },
      purchaseId: null,
      shipments: [{ ...packet(), purpose: "unknown" }],
    } satisfies RecordShipmentEvidenceInput;
    const first = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    const replay = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(replay.shipmentIds).toEqual(first.shipmentIds);
    expect(replay.insertedObservations).toBe(0);
    const code = first.shipmentIds[0];
    if (!code) throw new Error("Synthetic Shipment missing");
    const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
    expect(
      await executeEntity(kernel, {
        action: "get",
        entity: "shipment",
        id: code,
        missing: "error",
      }),
    ).toMatchObject({ item: { purpose: "incoming" } });
    await executeEntity(kernel, {
      action: "bulkUpdate",
      entity: "shipment",
      ids: [code],
      data: { purpose: "outgoing" },
    });
    await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(
      await executeEntity(kernel, {
        action: "get",
        entity: "shipment",
        id: code,
        missing: "error",
      }),
    ).toMatchObject({ item: { purpose: "outgoing" } });
    const timeline = await readShipmentTimeline(ctx.db, code);
    expect(timeline.observations).toHaveLength(1);
    expect(timeline.observations[0]?.source).toMatchObject({
      kind: "sms_export",
      externalKey: "synthetic-thread:message-one",
      sender: "Synthetic Parcel Carrier",
      sentAt: input.source.sentAt,
    });
    const captures = await getDb(ctx.db).select().from(shipmentSourceCapture);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.source).toEqual(input.source);
    expect(captures[0]?.actorUserId).toBe(ctx.actor.userId);
    if (input.source.kind !== "sms_export")
      throw new Error("Synthetic SMS missing");
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          ...input,
          source: {
            ...input.source,
            sentAt: {
              kind: "local",
              value: "2026-06-03T09:05:00",
              timezone: null,
            },
          },
        },
        ctx.actor,
      ),
    ).rejects.toThrow("America/Los_Angeles");
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          ...input,
          source: { ...input.source, content: "Synthetic changed message" },
        },
        ctx.actor,
      ),
    ).rejects.toThrow("exported SMS source changed");
    expect(
      (await readShipmentTimeline(ctx.db, code)).observations,
    ).toHaveLength(1);
    const otherUserId = testUserId("synthetic-sms-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic second member",
      email: "sms-member@example.com",
      emailVerified: true,
    });
    await recordShipmentEvidence(
      ctx.db,
      {
        ...input,
        source: { ...input.source, fileName: "synthetic-second-export.txt" },
        shipments: [{ ...packet(), shipmentId: code }],
      },
      { ...ctx.actor, userId: otherUserId },
    );
    const report = await shipmentTrackingReport(ctx.db, code);
    const timelineBlock = report.find((block) => block.kind === "records");
    if (timelineBlock?.kind !== "records")
      throw new Error("Synthetic timeline missing");
    expect(timelineBlock.rows).toHaveLength(1);
    expect(timelineBlock.rows[0]?.sources).toEqual(
      expect.arrayContaining([
        {
          icon: "textMessage",
          label: "Text from Synthetic Parcel Carrier · synthetic-carrier.txt",
        },
        {
          icon: "textMessage",
          label:
            "Text from Synthetic Parcel Carrier · synthetic-second-export.txt",
        },
      ]),
    );
  });

  it("keeps member edits active when a keyed source publishes another revision", async () => {
    const input = capture("keyed-edit");
    const first = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    const code = first.shipmentIds[0];
    if (!code) throw new Error("Synthetic Shipment missing");
    const original = (await readShipmentTimeline(ctx.db, code)).observations[0];
    if (!original) throw new Error("Synthetic observation missing");
    await editShipmentObservation(
      ctx.db,
      {
        shipmentId: code,
        observationId: original.observationId,
        patch: {
          rawStatus: "Member verified pickup",
          location: null,
          time: { kind: "date", value: "2025-06-03" },
        },
      },
      ctx.actor,
    );
    const revised = packet();
    revised.observations = revised.observations.map((event) => ({
      ...event,
      rawStatus: "Later source revision",
    }));
    await recordShipmentEvidence(
      ctx.db,
      capture(
        "keyed-edit",
        [revised],
        new Date().toISOString(),
        "Synthetic later source revision",
      ),
      ctx.actor,
    );
    const report = await readShipmentTimeline(ctx.db, code);
    expect(report.timeline).toHaveLength(1);
    expect(report.timeline[0]?.event.rawStatus).toBe("Member verified pickup");
    expect(report.timeline[0]?.event.time).toEqual({
      kind: "date",
      value: "2025-06-03",
    });
    expect(report.observations).toHaveLength(3);
    const memberRevision = report.observations.find(
      (entry) => entry.memberReviewed,
    );
    expect(memberRevision).toBeDefined();
    const edits = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .innerJoin(shipment, eq(shipment.id, auditLog.entityId))
      .where(eq(shipment.shortcode, code));
    expect(edits.map((row) => row.changes?.observationEvidence)).toContainEqual(
      { from: [original.evidenceRef], to: [memberRevision!.evidenceRef] },
    );
    expect(
      report.observations.filter((observation) => observation.superseded),
    ).toHaveLength(2);
  });

  it("joins each shipment evidence revision to its audit receipt without duplicating retries", async () => {
    const input = capture("audit-replay");
    const actor = { ...ctx.actor, channel: "mcp" as const };
    const first = await recordShipmentEvidence(ctx.db, input, actor);
    const code = first.shipmentIds[0]!;
    await recordShipmentEvidence(ctx.db, input, actor);
    const revised = packet();
    revised.observations[0]!.rawStatus = "Synthetic revised scan";
    await recordShipmentEvidence(
      ctx.db,
      capture(
        "audit-replay",
        [revised],
        "2026-06-07T10:00:00Z",
        "Synthetic revised evidence",
      ),
      actor,
    );
    const timeline = await readShipmentTimeline(ctx.db, code);
    const entries = await getDb(ctx.db)
      .select({ audit: auditLog })
      .from(auditLog)
      .innerJoin(shipment, eq(shipment.id, auditLog.entityId))
      .where(eq(shipment.shortcode, code));
    const receipts = entries
      .map(({ audit }) => audit)
      .filter((row) => row.changes?.observationEvidence);
    expect(receipts).toHaveLength(2);
    expect(timeline.observations).toHaveLength(2);
    for (const observation of timeline.observations) {
      expect(observation.evidenceRef).toMatch(/^[a-f0-9]{64}$/u);
      expect(receipts).toContainEqual(
        expect.objectContaining({
          userId: actor.userId,
          channel: actor.channel,
          action: "update",
          changes: {
            observationEvidence: { from: null, to: [observation.evidenceRef] },
          },
        }),
      );
    }
    expect(JSON.stringify(receipts.map((row) => row.changes))).not.toContain(
      "Synthetic",
    );
  });

  it("replays a package without duplicate observations, financial writes or inventory receipts", async () => {
    const input = capture("replay");
    const first = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    const repeat = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(repeat.shipmentIds).toEqual(first.shipmentIds);
    expect(repeat).toMatchObject({
      insertedObservations: 0,
      repeatedObservations: 1,
    });
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(shipmentObservation)).toHaveLength(
      1,
    );
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
    const firstCarrier = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Parcel Carrier",
    });
    const secondCarrier = await createRepoIdentity(ctx, "vendor", {
      name: "Other synthetic carrier",
    });
    const identities = await getDb(ctx.db).select().from(vendor);
    await updateShipmentWhere(
      ctx.db,
      {
        carrierId: identities.find(
          (row) => row.shortcode === firstCarrier.output.id,
        )!.id,
      },
      eq(shipment.shortcode, first.shipmentIds[0]!),
    );
    const collision = packet("EXAMPLE-COLLISION");
    collision.carrierName = "Other synthetic carrier";
    collision.observations[0]!.carrierName = collision.carrierName;
    const other = await recordShipmentEvidence(
      ctx.db,
      capture("carrier-collision", [collision]),
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      {
        trackingNumber: "EXAMPLE-123",
        carrierId: identities.find(
          (row) => row.shortcode === secondCarrier.output.id,
        )!.id,
      },
      eq(shipment.shortcode, other.shipmentIds[0]!),
    );
    const boundReplay = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(boundReplay.shipmentIds).toEqual(first.shipmentIds);
    expect(boundReplay.unresolvedPackages).toEqual([]);
  });

  it("keeps source revisions and ignores superseded observations in milestones", async () => {
    const input = capture("revision");
    const first = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    const revised = packet();
    revised.observations[0] = {
      ...revised.observations[0]!,
      time: { kind: "instant", value: "2026-06-03T11:00:00Z" },
      rawStatus: "Corrected pickup time",
    };
    await recordShipmentEvidence(
      ctx.db,
      capture(
        "revision",
        [revised],
        "2026-06-06T10:00:00Z",
        "Synthetic corrected capture",
      ),
      ctx.actor,
    );
    const timeline = await readShipmentTimeline(ctx.db, first.shipmentIds[0]!);
    expect(timeline.observations).toHaveLength(2);
    expect(timeline.timeline).toHaveLength(1);
    expect(timeline.milestones.carrierPossessionAt).toBe(
      "2026-06-03T11:00:00.000Z",
    );
    expect(
      await getDb(ctx.db).select().from(shipmentSourceCapture),
    ).toHaveLength(2);
  });

  it("retains split packages and does not globally identify reused tracking numbers", async () => {
    const tracking = "9400000000000000000001";
    const label = `420000000000${tracking}`;
    const first = await recordShipmentEvidence(
      ctx.db,
      capture("first", [packet(label), packet("EXAMPLE-456")]),
      ctx.actor,
    );
    const unrelated = await recordShipmentEvidence(
      ctx.db,
      capture("another-order", [
        {
          ...packet(tracking),
          observations: packet(tracking).observations.map((event) => ({
            ...event,
            time: { kind: "date", value: "2026-09-03" },
          })),
        },
      ]),
      ctx.actor,
    );
    expect(first.shipmentIds).toHaveLength(2);
    expect(unrelated.shipmentIds[0]).not.toBe(first.shipmentIds[0]);
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(3);
  });

  describe("a tracking number seen again", () => {
    const seen = (
      key: string,
      kind: "carrier_possession" | "delivered",
      day: string,
      carrierName = "UPS",
    ) => {
      const parcel = packet("1Z999AA10123456784");
      return capture(
        key,
        [
          {
            ...parcel,
            carrierName,
            observations: parcel.observations.map((event) => ({
              ...event,
              kind,
              carrierName,
              time: { kind: "date" as const, value: day },
            })),
          },
        ],
        `${day}T18:00:00Z`,
      );
    };
    const record = (...input: Parameters<typeof seen>) =>
      recordShipmentEvidence(ctx.db, seen(...input), ctx.actor);
    const parcels = () =>
      getDb(ctx.db)
        .select({
          id: shipment.shortcode,
          carrierId: shipment.carrierId,
          trackingNumber: shipment.trackingNumber,
        })
        .from(shipment)
        .orderBy(asc(shipment.createdAt));

    beforeEach(async () => {
      for (const name of ["UPS", "USPS"])
        await insertWithShortcode(ctx.db, "vendor", { name });
    });

    it.each(["UPS", "USPS"])(
      "is a new Shipment more than 60 days later (%s)",
      async (carrierName) => {
        const first = await record("first", "delivered", "2026-06-03");
        const [original] = await parcels();
        const later = [
          "reused",
          "carrier_possession",
          "2026-08-04",
          carrierName,
        ] as const;
        const reused = await record(...later);
        expect(reused.unresolvedPackages).toEqual([]);
        expect(reused.shipmentIds).toHaveLength(1);
        expect(reused.shipmentIds).not.toEqual(first.shipmentIds);
        const both = await parcels();
        expect(both).toHaveLength(2);
        expect(both[0]).toEqual(original);
        // Replays and nearby scans from other sources keep to their own parcel.
        expect((await record(...later)).shipmentIds).toEqual(
          reused.shipmentIds,
        );
        expect(
          (await record("first", "delivered", "2026-06-03")).shipmentIds,
        ).toEqual(first.shipmentIds);
        expect(
          (await record("other", "delivered", "2026-08-06", carrierName))
            .shipmentIds,
        ).toEqual(reused.shipmentIds);
        expect(await parcels()).toEqual(both);
      },
    );

    it("joins the existing Shipment from the same carrier within 60 days", async () => {
      const first = await record("first", "carrier_possession", "2026-06-03");
      const next = await record("next", "delivered", "2026-08-02");
      expect(next.unresolvedPackages).toEqual([]);
      expect(next.shipmentIds).toEqual(first.shipmentIds);
      expect(await parcels()).toHaveLength(1);
    });

    it("holds another carrier's claim within 60 days for review", async () => {
      await record("first", "carrier_possession", "2026-06-03");
      const before = await parcels();
      const conflict = await record(
        "conflict",
        "delivered",
        "2026-06-05",
        "USPS",
      );
      expect(conflict.shipmentIds).toEqual([]);
      expect(conflict.unresolvedPackages).toHaveLength(1);
      expect(await parcels()).toEqual(before);
    });
  });

  it.each([true, false])(
    "enforces tracking uniqueness for concurrent direct writers (label first %s)",
    async (labelFirst) => {
      await recordShipmentEvidence(
        ctx.db,
        capture("race-seed", [packet("EXAMPLE-SEED")]),
        ctx.actor,
      );
      const [original] = await getDb(ctx.db).select().from(shipmentObservation);
      if (!original) throw new Error("Synthetic race evidence missing");
      const canonical = "9400000000000000000001";
      const label = `420000000000${canonical}`;
      const attempt = (key: string, trackingNumber: string) =>
        withTransactionDatabase(ctx.db, async (tdb) => {
          // insertDirect (insertWithShortcode) enforces application shipment
          // identity guards on the header insert while the raw observation
          // insert below seeds the competing date window.
          const created = await insertDirect(tdb, "shipment", {
            name: "Synthetic concurrent package",
            trackingNumber,
          });
          const [binding] = await getDb(tdb)
            .insert(shipmentSourcePackage)
            .values({
              shipmentId: created.id,
              sourceKey: original.sourceKey,
              packageKey: key,
            })
            .returning();
          if (!binding) throw new Error("Synthetic race binding missing");
          await getDb(tdb)
            .insert(shipmentObservation)
            .values({
              ...original,
              id: undefined,
              shipmentId: created.id,
              sourcePackageId: binding.id,
              event: { ...original.event, trackingNumber },
            });
          return created.id;
        });
      const numbers = labelFirst ? [label, canonical] : [canonical, label];
      const outcomes = await Promise.allSettled(
        numbers.map((number, index) => attempt(`race-${index}`, number)),
      );
      const refused = {
        cause: { code: "23505", constraint: "Shipment_tracking_period_unique" },
      };
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject(refused);
      await expect(attempt("race-after", numbers[1]!)).rejects.toMatchObject(
        refused,
      );
      const stored = await getDb(ctx.db)
        .select()
        .from(shipment)
        .where(inArray(shipment.trackingNumber, [label, canonical]));
      expect(stored).toHaveLength(1);
    },
  );

  it("retains handoff references and all observations through explicit merge", async () => {
    const internationalCarrier = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Parcel Carrier",
    });
    const postalCarrier = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Postal Carrier",
    });
    const primaryQuote = "Synthetic Parcel Carrier tracking EXAMPLE-123";
    const initialPacket = packet();
    initialPacket.carrierClaims = [
      {
        trackingNumber: "EXAMPLE-123",
        carrierName: "Synthetic Parcel Carrier",
        role: "carrier",
        service: null,
        evidence: { kind: "statement", quote: primaryQuote },
      },
    ];
    const first = await recordShipmentEvidence(
      ctx.db,
      capture(
        "international",
        [initialPacket],
        "2026-06-06T09:00:00Z",
        primaryQuote,
      ),
      ctx.actor,
    );
    const handoff = packet("EXAMPLE-LAST-MILE");
    handoff.carrierName = "Synthetic Postal Carrier";
    handoff.observations = handoff.observations.map((event) => ({
      ...event,
      carrierName: handoff.carrierName,
      kind: "delivered",
    }));
    const postalQuote = "Synthetic Postal Carrier tracking EXAMPLE-LAST-MILE";
    handoff.carrierClaims = [
      {
        trackingNumber: "EXAMPLE-LAST-MILE",
        carrierName: "Synthetic Postal Carrier",
        role: "carrier",
        service: null,
        evidence: { kind: "label", quote: postalQuote },
      },
    ];
    const last = await recordShipmentEvidence(
      ctx.db,
      capture("last-mile", [handoff], "2026-06-06T09:00:00Z", postalQuote),
      ctx.actor,
    );
    await updateShipmentWhere(
      ctx.db,
      {
        notes: "Synthetic keeper note",
        extraTrackingNumbers: [
          { carrierId: null, carrierName: null, trackingNumber: "EXAMPLE-123" },
          {
            carrierId: null,
            carrierName: "Synthetic legacy carrier label",
            trackingNumber: "example-123",
          },
        ],
      },
      eq(shipment.shortcode, first.shipmentIds[0]!),
    );
    await updateShipmentWhere(
      ctx.db,
      { notes: "Synthetic donor note" },
      eq(shipment.shortcode, last.shipmentIds[0]!),
    );
    await mergeShipment(
      ctx.db,
      { sourceId: last.shipmentIds[0], targetId: first.shipmentIds[0] },
      ctx.actor,
    );
    const report = await readShipmentTimeline(ctx.db, last.shipmentIds[0]!);
    expect(report.shipmentId).toBe(first.shipmentIds[0]);
    expect(report.observations).toHaveLength(2);
    const [survivor] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, report.shipmentId));
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(vendor)
          .where(eq(vendor.id, survivor!.carrierId!))
      )[0]?.shortcode,
    ).toBe(internationalCarrier.output.id);
    expect(survivor?.extraTrackingNumbers).toMatchObject([
      {
        trackingNumber: "EXAMPLE-LAST-MILE",
        carrierId: postalCarrier.output.id,
      },
    ]);
    expect(survivor?.notes).toBe(
      "Synthetic keeper note\n\nSynthetic donor note",
    );
    expect(await getDb(ctx.db).select().from(shipment)).toHaveLength(2);
  });

  it("reads and uploads a new Email capture before the money lock, not under it", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const emailInput = async (messageId: string, checksum: string) => {
      await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        messageId,
        checksum,
        content: {
          snippet: null,
          bodyText: `Synthetic ${messageId} shipped. Tracking EXAMPLE-${messageId}.`,
          bodyHtml: null,
        },
      });
      const [message] = await getDb(ctx.db)
        .select({
          shortcode: email.shortcode,
          contentObjectKey: orderMail.contentObjectKey,
        })
        .from(email)
        .innerJoin(orderMail, eq(orderMail.id, email.orderMailId))
        .where(eq(email.messageId, messageId));
      if (!message?.contentObjectKey)
        throw new Error("Synthetic retained Email missing");
      const input: RecordShipmentEvidenceInput = {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", message.shortcode),
          checksum,
        },
        purchaseId: null,
        shipments: [packet(`EXAMPLE-${messageId}`)],
      };
      // Losing the original makes any later read of it fail.
      const dropOriginal = () =>
        productionOrderMailContentStorage.delete(message.contentObjectKey!);
      return { input, dropOriginal };
    };
    clearPreparedSourceCaptures();
    const prepared = await emailInput("synthetic-prepared", "d".repeat(64));
    await prepareShipmentEvidenceCapture(ctx.db, prepared.input, ctx.actor);
    await prepared.dropOriginal();
    // The locked write only inserts the capture row prepared outside it.
    const recorded = await recordShipmentEvidence(
      ctx.db,
      prepared.input,
      ctx.actor,
    );
    expect(recorded.shipmentIds).toHaveLength(1);
    const [captured] = await getDb(ctx.db)
      .select()
      .from(shipmentSourceCapture)
      .where(eq(shipmentSourceCapture.checksum, "d".repeat(64)));
    expect(captured?.contentObjectKey).toEqual(expect.any(String));
    expect(JSON.stringify(captured?.extractedEvidence)).toContain(
      "synthetic-prepared shipped",
    );

    // Unprepared (another isolate), the write still reads the original itself.
    clearPreparedSourceCaptures();
    const unprepared = await emailInput("synthetic-unprepared", "e".repeat(64));
    await unprepared.dropOriginal();
    await expect(
      recordShipmentEvidence(ctx.db, unprepared.input, ctx.actor),
    ).rejects.toThrow(/not found/);
  });

  it("converges a page of Shipments in bounded lock chunks", async ({
    onTestFinished,
  }) => {
    const merchant = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Chunk Merchant",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: merchant.id,
      date: "2026-11-29",
      orderId: null,
    });
    await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic linked box",
      purchaseId: order.id,
      orderId: "SYN-CHUNK-7",
    });
    const boxes = [];
    for (let index = 0; index < 23; index++)
      boxes.push(
        await insertWithShortcode(ctx.db, "shipment", {
          name: `Synthetic chunk box ${index}`,
          purchaseId: null,
          orderId: "SYN-CHUNK-7",
        }),
      );
    const lockSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => lockSpy.mockRestore());
    expect((await convergeShipmentsPage(ctx.db, null)).after).toBeNull();
    expect(
      lockSpy.mock.calls.filter(
        ([, , options]) => options?.label === "shipment.converge_unlinked",
      ),
    ).toHaveLength(3);
    const rows = await getDb(ctx.db)
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(
        inArray(
          shipment.id,
          boxes.map((box) => box.id),
        ),
      );
    expect(rows).toHaveLength(23);
    expect(new Set(rows.map((row) => row.purchaseId))).toEqual(
      new Set([order.id]),
    );
  });

  it("checks owned Email originals and checksums before retaining evidence", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-shipment",
      checksum: "a".repeat(64),
      receivedAt: new Date("2026-09-21T01:00:00Z"),
    });
    const [message] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.messageId, "synthetic-shipment"));
    if (!message) throw new Error("Synthetic Email missing");
    const input: RecordShipmentEvidenceInput = {
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", message.shortcode),
        checksum: "a".repeat(64),
      },
      purchaseId: null,
      shipments: [packet()],
    };
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          ...input,
          source: {
            ...input.source,
            kind: "email",
            emailId: parseShortcodeFor("email", message.shortcode),
            checksum: "b".repeat(64),
          },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed/);
    expect(await getDb(ctx.db).select().from(shipment)).toEqual([]);
    const scan = input.shipments[0]?.observations[0];
    if (!scan) throw new Error("Synthetic scan missing");
    scan.timeBasis = "notification_received";
    scan.time = { kind: "date", value: "2026-09-21" };
    await expect(
      recordShipmentEvidence(ctx.db, input, ctx.actor),
    ).rejects.toThrow(/Los Angeles calendar date/);
    expect(await getDb(ctx.db).select().from(shipment)).toEqual([]);
    scan.kind = "delivered";
    scan.timeBasis = "estimate";
    scan.time = { kind: "date", value: "2026-09-23" };
    const result = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(result.shipmentIds).toHaveLength(1);
    const update = packet();
    update.observations[0]!.time = { kind: "date", value: "2026-09-20" };
    expect(
      (
        await recordShipmentEvidence(
          ctx.db,
          capture("notification-identity", [update]),
          ctx.actor,
        )
      ).shipmentIds,
    ).toEqual(result.shipmentIds);
    const shipmentId = result.shipmentIds[0];
    if (!shipmentId) throw new Error("Synthetic Shipment missing");
    const source = {
      entityKind: "email",
      entityId: message.shortcode,
    } as const;
    const connected = await getConnectedRecords(ctx.db, {
      source,
      viewKey: "entity:shipment",
    });
    expect(connected.items.map((item) => item.target.entityId)).toEqual([
      shipmentId,
    ]);
    expect(connected.items[0]?.paths[0]?.at(-1)?.via?.label).toBe(
      "Tracking evidence",
    );
    const reverse = await getConnectedRecords(ctx.db, {
      source: { entityKind: "shipment", entityId: shipmentId },
      viewKey: "entity:email",
    });
    expect(reverse.items.map((item) => item.target.entityId)).toEqual([
      message.shortcode,
    ]);
    const graph = await getEntityGraph(ctx.db, {
      roots: [source],
      entityKinds: ["shipment"],
    });
    expect(
      graph.edges.some((edge) => edge.relationshipKey === "tracking-emails"),
    ).toBe(true);
    const otherMember = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const seller = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic other seller",
    });
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          ...input,
          shipments: input.shipments.map((parcel) => ({
            ...parcel,
            carrierId: parseShortcodeFor("vendor", seller.output.id),
          })),
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/names another carrier/);
    const account = await createRepoIdentity(ctx, "vendorAccount", {
      vendorId: seller.output.id,
      ledgerPartyId: otherMember.output.id,
    });
    const order = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.output.id,
      vendorAccountId: account.output.id,
    });
    await expect(
      recordShipmentEvidence(
        ctx.db,
        {
          ...capture("foreign-attachment", [
            { ...packet(), shipmentId: result.shipmentIds[0]! },
          ]),
          purchaseId: order.output.id,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/different members/);
  });

  it("keeps source package identity stable through a carrier Vendor merge", async () => {
    const carrier = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic old carrier",
    });
    const keeper = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic canonical carrier",
    });
    const input = capture("carrier-identity", [
      {
        ...packet(),
        carrierId: carrier.output.id,
        carrierName: "Synthetic old carrier",
        sourceShipmentKey: null,
        observations: packet().observations.map((event) => ({
          ...event,
          carrierName: "Synthetic old carrier",
        })),
      },
    ]);
    const first = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [carrier.output.id] },
      ctx.actor,
    );
    const replay = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(replay.shipmentIds).toEqual(first.shipmentIds);
    expect(await getDb(ctx.db).select().from(shipmentObservation)).toHaveLength(
      1,
    );
  });

  it("preserves an explicitly detached Purchase association on replay", async () => {
    const seller = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic detached seller",
    });
    const order = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.output.id,
    });
    const input = { ...capture("detached"), purchaseId: order.output.id };
    const first = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    await associateShipment(
      ctx.db,
      { shipmentId: first.shipmentIds[0], purchaseId: null },
      ctx.actor,
    );
    await recordShipmentEvidence(ctx.db, input, ctx.actor);
    const [row] = await getDb(ctx.db).select().from(shipment);
    expect(row).toMatchObject({
      purchaseId: null,
      purchaseAssociationReviewed: true,
    });
  });

  it("pages past held Shop parcel evidence without replaying the same first batch", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const sync = await startShopSync(
      ctx.db,
      ctx.actor,
      world.party.id,
      "incremental",
    );
    for (const [i, number] of [
      "1Z999AA10123456784",
      "1Z999AA10123456785",
    ].entries()) {
      const mapped = await mapShopOrder(
        {
          id: "synthetic-shop-held-" + i,
          fulfillment: {
            events: [
              {
                type: "in_transit",
                tracking_number: number,
                carrier: "UPS",
                occurred_at: "2026-06-03T12:00:00Z",
                line_items: [
                  { title: "Unidentified parcel line", quantity: 1 },
                ],
              },
            ],
          },
        },
        true,
      );
      await intakeShopOrder(ctx.db, ctx.actor, world.party.id, sync, mapped);
    }
    const page = (dryRun: boolean, afterShopShipment?: string) =>
      backfillShopParcelItems(
        ctx.db,
        ctx.actor,
        recoverMailTrackingInputSchema.parse({
          batchSize: 1,
          dryRun,
          afterShopShipment,
          backfillShopItems: true,
        }),
      );
    const first = await page(true);
    expect(first).toMatchObject({
      matched: 1,
      applied: 0,
      remaining: 1,
      nextAfterShipment: expect.stringMatching(/^SHIP-/),
    });
    expect(first).toMatchObject({ preview: { eligible: 0, unresolved: 1 } });
    expect(first).toMatchObject(await page(false));
    expect(await page(false, first.nextAfterShipment!)).toEqual({
      matched: 1,
      applied: 0,
      remaining: 0,
      nextAfterShipment: null,
    });
  });

  it("keeps Shop parcel identity, quantity and expense evidence consistent", async () => {
    const db = getDb(ctx.db);
    const seller = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic parcel shop",
    });
    const order = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.output.id,
    });
    const makeItem = (name: string) =>
      createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name }),
        ctx.actor,
      );
    const mug = await makeItem("Synthetic mug"),
      cup = await makeItem("Synthetic cup");
    const title = "Synthetic drinkware";
    const addLine = (productId: typeof mug.id) =>
      createRepoIdentity(ctx, "expense", {
        name: title,
        purchaseId: order.output.id,
        productId,
        productQuantity: 1,
        cost: 12,
        trade: "other",
        lineBasis: "item_line",
      });
    const line = await addLine(mug.id);
    const [saved] = await db
      .select()
      .from(expense)
      .where(eq(expense.shortcode, line.output.id));
    const variantId = "gid://shopify/ProductVariant/777001";
    await ensureExternalSources(ctx.db, ["synthetic-shop"]);
    await db.insert(entityExternalId).values({
      entityId: cup.entityId,
      entityKind: "product",
      source: "synthetic-shop",
      kind: "item_number",
      externalId: variantId,
      isPrimary: true,
    });
    const parcel = await recordShipmentEvidence(
      ctx.db,
      {
        ...capture("shop-line-proof", [packet("EXAMPLE-615")]),
        purchaseId: order.output.id,
      },
      ctx.actor,
    );
    const shopItemsInput = (variant: string | null, quantity = 1) => ({
      shipmentCode: parcel.shipmentIds[0]!,
      purchaseId: saved!.purchaseId,
      items: [{ title, variantId: variant, quantity }],
    });
    const attach = (variant: string | null, quantity = 1) =>
      attachShopParcelItems(
        ctx.db,
        shopItemsInput(variant, quantity),
        ctx.actor,
        "SHP-TEST1",
      );
    const preview = (variant: string | null, quantity = 1) =>
      previewShopParcelItems(ctx.db, shopItemsInput(variant, quantity));
    expect(await preview(variantId)).toBe("ambiguous");
    expect(await preview(null, 6)).toBe("quantityConflict");
    expect(await preview(null)).toBe("eligible");
    expect(await attach(variantId)).toBe(0);
    expect(await attach(null, 6)).toBe(0);
    const cupLine = await addLine(cup.id);
    expect(await attach(null)).toBe(0);
    const sameItem = { title, variantId, quantity: 1 };
    expect(
      await attachShopParcelItems(
        ctx.db,
        {
          shipmentCode: parcel.shipmentIds[0]!,
          purchaseId: saved!.purchaseId,
          items: [sameItem, sameItem],
        },
        ctx.actor,
        "SHP-TEST1",
      ),
    ).toBe(0);
    expect(
      await attachShopParcelItems(
        ctx.db,
        {
          shipmentCode: parcel.shipmentIds[0]!,
          purchaseId: saved!.purchaseId,
          items: [
            sameItem,
            { title: "No match", variantId: null, quantity: 1 },
          ],
        },
        ctx.actor,
        "SHP-TEST1",
      ),
    ).toBe(0);
    expect(await attach(variantId)).toBe(1);
    expect(await attach(variantId)).toBe(0);
    const second = await recordShipmentEvidence(
      ctx.db,
      {
        ...capture("shop-line-sibling", [packet("EXAMPLE-616")]),
        purchaseId: order.output.id,
      },
      ctx.actor,
    );
    const sibling = (
      purchaseId: Parameters<typeof attachShopParcelItems>[1]["purchaseId"],
    ) =>
      attachShopParcelItems(
        ctx.db,
        {
          shipmentCode: second.shipmentIds[0]!,
          purchaseId,
          items: [sameItem],
        },
        ctx.actor,
        "SHP-TEST1",
      );
    expect(await sibling(null)).toBe(0);
    expect(await sibling(saved!.purchaseId)).toBe(0);
    const [linked] = await db
      .select()
      .from(expense)
      .where(eq(expense.shortcode, cupLine.output.id));
    expect(await db.select().from(shipmentItem)).toMatchObject([
      { productId: cup.entityId, expenseId: linked!.id, quantity: 1 },
    ]);
    const code = parcel.shipmentIds[0]!;
    const emptyCode = second.shipmentIds[0]!;
    const missingContents = async () => {
      const checks = await liveFailingChecks(
        ctx.db,
        [code, emptyCode].map((shortcode) => ({
          entity: "shipment" as const,
          shortcode,
        })),
      );
      return [code, emptyCode].map((key) =>
        checks.get(key)?.has("shipment_contents"),
      );
    };
    expect(await missingContents()).toEqual([false, true]);
    const broken = async (target = code) =>
      (
        await liveFailingChecks(ctx.db, [
          { entity: "shipment", shortcode: target },
        ])
      )
        .get(target)
        ?.has("shipment_item_integrity");
    expect(await broken()).toBe(false);
    await db
      .update(shipmentItem)
      .set({ quantity: 6 })
      .where(eq(shipmentItem.expenseId, linked!.id));
    expect(await broken()).toBe(true);
    expect(
      JSON.stringify(await shipmentOperatorReport(ctx.db, code)),
    ).toContain("Parcel quantities exceed the linked purchase line");
    await db
      .update(shipmentItem)
      .set({ quantity: 1 })
      .where(eq(shipmentItem.expenseId, linked!.id));
    expect(await broken()).toBe(false);
    await db
      .update(shipmentItem)
      .set({ expenseId: saved!.id })
      .where(eq(shipmentItem.expenseId, linked!.id));
    expect(await broken()).toBe(true);
    expect(
      JSON.stringify(await shipmentOperatorReport(ctx.db, code)),
    ).not.toContain(line.output.id);
    await db
      .update(shipmentItem)
      .set({ expenseId: linked!.id })
      .where(eq(shipmentItem.expenseId, saved!.id));
    const [other] = await db
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, second.shipmentIds[0]!));
    const [extra] = await db
      .insert(shipmentItem)
      .values({
        shipmentId: other!.id,
        expenseId: linked!.id,
        productId: cup.entityId,
        quantity: 1,
      })
      .returning();
    const refresh = async (removed: boolean) => {
      const result = await refreshDerivedForWrite(ctx.db, derivedComputes, [
        {
          table: "ShipmentItem",
          ids: [extra!.id],
          columns: ["shipmentId", "expenseId", "quantity"],
          created: !removed,
          ...(removed
            ? { previous: { expenseId: [linked!.id], shipmentId: [other!.id] } }
            : {}),
        },
      ]);
      expect(result.broad).not.toContain("shipment.dataQuality");
      const snapshots = await db
        .select({ checks: qualitySnapshot.checks })
        .from(qualitySnapshot)
        .where(eq(qualitySnapshot.kind, "shipment"));
      expect(
        snapshots
          .map((row) => row.checks.shipment_contents)
          .sort((a, b) => String(a).localeCompare(String(b))),
      ).toEqual(removed ? ["gap", "pass"] : ["pass", "pass"]);
      return snapshots.map((row) => row.checks.shipment_item_integrity);
    };
    expect(await refresh(false)).toEqual(["gap", "gap"]);
    expect(await missingContents()).toEqual([false, false]);
    await db
      .update(shipmentItem)
      .set({ quantity: null })
      .where(eq(shipmentItem.id, extra!.id));
    expect(await broken()).toBe(true);
    await db
      .update(shipmentItem)
      .set({ quantity: 1 })
      .where(eq(shipmentItem.id, extra!.id));
    await db
      .update(shipment)
      .set({ purpose: "return" })
      .where(eq(shipment.id, other!.id));
    expect(await broken()).toBe(false);
    await db
      .update(expense)
      .set({ productQuantity: -1, cost: -1200n })
      .where(eq(expense.id, linked!.id));
    expect(await broken(emptyCode)).toBe(false);
    await db
      .update(shipmentItem)
      .set({ quantity: 2 })
      .where(eq(shipmentItem.id, extra!.id));
    expect(await broken(emptyCode)).toBe(true);
    await db
      .update(expense)
      .set({ productQuantity: 1, cost: linked!.cost })
      .where(eq(expense.id, linked!.id));
    await db
      .update(shipment)
      .set({ purpose: "incoming" })
      .where(eq(shipment.id, other!.id));
    expect(await broken()).toBe(true);
    await db.delete(shipmentItem).where(eq(shipmentItem.id, extra!.id));
    expect(await refresh(true)).toEqual(["pass", "pass"]);
    expect(await missingContents()).toEqual([false, true]);
    await db
      .update(shipment)
      .set({ purpose: "return" })
      .where(eq(shipment.id, other!.id));
    expect(await missingContents()).toEqual([false, false]);
    await db
      .update(shipment)
      .set({ purpose: "incoming" })
      .where(eq(shipment.id, other!.id));
    expect(await broken()).toBe(false);
    await db
      .update(shipmentItem)
      .set({ expenseId: null })
      .where(eq(shipmentItem.expenseId, linked!.id));
    expect(await sibling(saved!.purchaseId)).toBe(0);
  });

  it.each([1, 3])(
    "assigns and removes a single evidenced Purchase line with quantity %i on one parcel",
    async (quantity) => {
      const seller = await createRepoIdentity(ctx, "vendor", {
        name: "Synthetic parcel line seller",
      });
      const order = await createRepoIdentity(ctx, "purchase", {
        vendorId: seller.output.id,
      });
      const item = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic parcel line product" }),
        ctx.actor,
      );
      const line = await createRepoIdentity(ctx, "expense", {
        name: "Synthetic parcel line",
        purchaseId: order.output.id,
        productId: item.id,
        productQuantity: quantity,
        cost: 12,
        trade: "other",
        lineBasis: "item_line",
      });
      const parcel = await recordShipmentEvidence(
        ctx.db,
        capture("line-parcel", [packet("EXAMPLE-610")]),
        ctx.actor,
      );
      const sibling = await recordShipmentEvidence(
        ctx.db,
        capture("sibling-parcel", [packet("EXAMPLE-611")]),
        ctx.actor,
      );
      const input = {
        shipmentId: parcel.shipmentIds[0]!,
        purchaseId: order.output.id,
        parcelItem: {
          expenseId: line.output.id,
          productId: item.id,
          ...(quantity === 1 ? {} : { quantity }),
        },
      };
      const db = getDb(ctx.db);
      const findParcel = async (code = input.shipmentId) => {
        const [row] = await db
          .select()
          .from(shipment)
          .where(eq(shipment.shortcode, code));
        return row!;
      };
      const [savedLine] = await db
        .select()
        .from(expense)
        .where(eq(expense.shortcode, line.output.id));
      const removeAndDetach = {
        ...input,
        purchaseId: null,
        parcelItem: { ...input.parcelItem, action: "remove" },
      };
      await expect(
        associateShipment(ctx.db, input, {
          ...ctx.actor,
          runId: parseEntityId("run", crypto.randomUUID()),
        }),
      ).rejects.toThrow(/interactive member decision/);

      await expect(
        associateShipment(
          ctx.db,
          {
            ...input,
            parcelItem: { ...input.parcelItem, quantity: quantity + 1 },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/Expense/);
      await associateShipment(ctx.db, input, ctx.actor);
      const attached = await findParcel();
      expect(attached).toMatchObject({
        purchaseId: savedLine!.purchaseId,
        purchaseAssociationReviewed: true,
      });
      const readItems = () =>
        db
          .select()
          .from(shipmentItem)
          .where(eq(shipmentItem.shipmentId, attached.id));
      const readParcel = async () =>
        (
          await shipmentScaffold.get(
            ctx.db,
            [input.shipmentId],
            ["id", "purchaseId", "products", "displayName"],
          )
        ).data[0];
      expect(await readParcel()).toMatchObject({ products: [{ id: item.id }] });
      const initialItems = await readItems();
      expect(initialItems).toMatchObject([
        { expenseId: savedLine!.id, productId: item.entityId, quantity },
      ]);
      await associateShipment(ctx.db, input, ctx.actor);
      await expect(
        associateShipment(
          ctx.db,
          {
            ...removeAndDetach,
            parcelItem: {
              ...removeAndDetach.parcelItem,
              quantity: quantity + 1,
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/changed/);
      expect(await readItems()).toEqual(initialItems);
      await expect(
        associateShipment(
          ctx.db,
          { ...input, shipmentId: sibling.shipmentIds[0] },
          ctx.actor,
        ),
      ).rejects.toThrow(/Another Shipment already lists/);
      expect((await findParcel(sibling.shipmentIds[0])).purchaseId).toBeNull();

      await expect(
        associateShipment(
          ctx.db,
          { shipmentId: input.shipmentId, purchaseId: null },
          ctx.actor,
        ),
      ).rejects.toThrow(/expense-bound parcel items/);
      await associateShipment(
        ctx.db,
        { ...removeAndDetach, purchaseId: input.purchaseId },
        ctx.actor,
      );
      const attachSyntheticLine = () =>
        attachShopParcelItems(
          ctx.db,
          {
            shipmentCode: input.shipmentId,
            purchaseId: savedLine!.purchaseId,
            items: [
              { title: "Synthetic parcel line", variantId: null, quantity: 1 },
            ],
          },
          ctx.actor,
          "SHP-TEST1",
        );
      expect(await attachSyntheticLine()).toBe(0);
      expect(await readItems()).toEqual([]);
      const removed = await readParcel();
      expect(removed).toMatchObject({
        purchaseId: input.purchaseId,
        products: [],
      });
      expect(removed?.displayName).not.toContain(
        "Synthetic parcel line product",
      );
      await associateShipment(ctx.db, input, ctx.actor);
      expect(await readParcel()).toMatchObject({ products: [{ id: item.id }] });
      const reattachedItems = await readItems();
      await db
        .update(expense)
        .set({ productQuantity: 2 })
        .where(eq(expense.id, savedLine!.id));
      await expect(associateShipment(ctx.db, input, ctx.actor)).rejects.toThrow(
        /Expense with the exact unit count/,
      );
      expect(await readItems()).toEqual(reattachedItems);
      // Inverting the stored association leaves later line edits alone.
      await associateShipment(ctx.db, removeAndDetach, ctx.actor);
      await associateShipment(ctx.db, removeAndDetach, ctx.actor);
      expect(await readItems()).toEqual([]);
      expect(await findParcel()).toMatchObject({
        purchaseId: null,
        purchaseAssociationReviewed: true,
      });
      await expect(associateShipment(ctx.db, input, ctx.actor)).rejects.toThrow(
        /reviewed or differently associated/,
      );
      expect(await attachSyntheticLine()).toBe(0);
      expect(await readItems()).toEqual([]);
      const audits = await db
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(eq(auditLog.entityId, attached.id));
      expect(
        audits.filter(({ changes }) => changes && "parcelItem" in changes),
      ).toHaveLength(4);
    },
  );

  it("enriches a legacy estimate under the same occurrence and replays without duplication", async () => {
    const base = packet();
    const today = householdLocalDate();
    const start = shiftPlainDate(today, 2);
    const end = shiftPlainDate(today, 4);
    const capturedAt = new Date().toISOString();
    const forecast = datedDeliveryEstimate(start, end)!;
    const { estimateBounds, ...legacyForecast } = forecast;
    const scan = {
      ...base.observations[0]!,
      time: { kind: "instant", value: capturedAt },
    } as const;
    const legacyEvent = {
      ...scan,
      ...legacyForecast,
      rawStatus: "Estimated delivery",
    };
    const old = capture(
      "estimate-bounds",
      [{ ...base, observations: [scan, legacyEvent] }],
      capturedAt,
    );
    const first = await recordShipmentEvidence(ctx.db, old, ctx.actor);
    expect(first).toMatchObject({
      shipmentIds: [expect.any(String)],
      insertedObservations: 2,
    });
    const fresh = capture(
      "estimate-bounds",
      [{ ...base, observations: [scan, { ...legacyEvent, estimateBounds }] }],
      capturedAt,
    );
    await recordShipmentEvidence(ctx.db, fresh, ctx.actor);
    const replay = await recordShipmentEvidence(ctx.db, fresh, ctx.actor);
    expect(replay).toMatchObject({
      insertedObservations: 0,
      repeatedObservations: 2,
    });
    const oldReplay = await recordShipmentEvidence(ctx.db, old, ctx.actor);
    expect(oldReplay.insertedObservations).toBe(0);
    const timeline = await readShipmentTimeline(ctx.db, first.shipmentIds[0]!);
    expect(timeline.observations).toHaveLength(3);
    expect(timeline.timeline).toHaveLength(2);
    expect(
      timeline.timeline.find(({ event }) => event.timeBasis === "estimate")
        ?.event,
    ).toMatchObject({
      sourceEventKey: `estimate:${end}`,
      estimateBounds: { from: start, until: end },
    });
    expect(timeline.milestones.deliveredAt).toBeNull();
    const middle = shiftPlainDate(start, 1);
    expect(await loadCalendarShipmentDates(ctx.db, middle, middle)).toEqual([
      expect.objectContaining({
        shortcode: first.shipmentIds[0],
        stage: "eta",
        date: start,
        endDate: end,
      }),
    ]);
  });

  it("leads with the latest carrier ETA and keeps conflicting estimates off the scan timeline", async () => {
    const today = householdLocalDate();
    const carrierDay = shiftPlainDate(today, 2);
    const merchantDay = shiftPlainDate(today, 3);
    const capturedAt = new Date().toISOString();
    const trackingNumber = "1Z999AA10123456784";
    const base = { ...packet(trackingNumber), carrierName: "UPS" };
    const scan = {
      ...base.observations[0]!,
      carrierName: "UPS",
      time: { kind: "instant", value: capturedAt },
    } as const;
    const forecast = (day: string) => ({
      ...scan,
      ...datedDeliveryEstimate(day, day)!,
      rawStatus: "Estimated delivery",
    });
    const first = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "carrier_api",
          provider: "parcel",
          externalAccountKey: "parcel:synthetic",
          carrierCode: "ups",
          trackingNumber,
          capturedAt,
          content: "Synthetic carrier tracking",
        },
        purchaseId: null,
        shipments: [{ ...base, observations: [scan, forecast(carrierDay)] }],
      },
      ctx.actor,
    );
    const code = first.shipmentIds[0]!;
    const quote = `UPS Tracking ID ${trackingNumber}`;
    const merchant = await recordShipmentEvidence(
      ctx.db,
      capture(
        "merchant-estimate",
        [
          {
            ...base,
            shipmentId: code,
            carrierClaims: [
              {
                trackingNumber,
                carrierName: "UPS",
                role: "carrier",
                service: null,
                evidence: { kind: "statement", quote },
              },
            ],
            observations: [scan, forecast(merchantDay)],
          },
        ],
        capturedAt,
        `${quote}. Estimated delivery ${merchantDay}.`,
      ),
      ctx.actor,
    );
    expect(merchant).toMatchObject({
      shipmentIds: [code],
      unresolvedPackages: [],
    });

    expect(
      await loadCalendarShipmentDates(ctx.db, carrierDay, merchantDay),
    ).toEqual([
      expect.objectContaining({
        shortcode: code,
        stage: "eta",
        date: carrierDay,
      }),
    ]);
    expect(await shipmentTrackingReport(ctx.db, code)).toMatchObject([
      {
        title: "Delivery estimates",
        rows: [
          { badges: [{ label: "Latest carrier estimate" }] },
          { badges: [{ label: "Conflicting estimate" }] },
        ],
      },
      { presentation: "timeline", rows: [{ title: "Synthetic pickup" }] },
      { disclosureLabel: expect.stringContaining("Retained observations") },
    ]);
  });

  it("retains A to B to A revisions without resurrecting old replays", async () => {
    const original = packet();
    const changed = {
      ...packet(),
      observations: packet().observations.map(
        (event): ShipmentEvidence["observations"][number] => ({
          ...event,
          rawStatus: "Synthetic corrected pickup",
          time: { kind: "instant", value: "2026-06-03T11:00:00Z" },
        }),
      ),
    };
    const first = await recordShipmentEvidence(
      ctx.db,
      capture("restored", [original]),
      ctx.actor,
    );
    const changedCapture = capture(
      "restored",
      [changed],
      "2026-06-06T10:00:00Z",
      "Synthetic changed snapshot",
    );
    await recordShipmentEvidence(ctx.db, changedCapture, ctx.actor);
    await recordShipmentEvidence(
      ctx.db,
      capture("restored", [original], "2026-06-06T11:00:00Z"),
      ctx.actor,
    );
    await recordShipmentEvidence(ctx.db, changedCapture, ctx.actor);
    const report = await readShipmentTimeline(ctx.db, first.shipmentIds[0]!);
    expect(report.observations).toHaveLength(3);
    expect(report.observations.filter((row) => !row.superseded)).toHaveLength(
      1,
    );
    expect(report.milestones.carrierPossessionAt).toBe(
      "2026-06-03T09:00:00.000Z",
    );
  });

  it("joins lifecycle sources only when retained links name the same parcel", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const tracker = (
      shipmentId: string,
      index = 0,
      order = "000-0000001-0000001",
    ) =>
      `https://www.amazon.com/progress-tracker/package?_encoding=UTF8&orderId=${order}&packageIndex=${index}&shipmentId=${shipmentId}`;
    const redirected = (href: string) =>
      `https://www.amazon.com/gp/r.html?C=SYNTHETIC&U=${encodeURIComponent(href)}&H=SYNTHETIC`;
    const key = (shipmentId: string, index = 0) =>
      `amazon:000-0000001-0000001:shipmentId=${shipmentId}:packageIndex=${index}`;
    const trackingless = (
      sourceShipmentKey: string,
      overrides: Partial<ShipmentEvidence> = {},
      value = "2026-06-03",
    ): ShipmentEvidence => ({
      ...packet(),
      sourceShipmentKey,
      distinctPackageEvidence: "Synthetic vendor notice for one package",
      carrierName: null,
      trackingNumber: null,
      observations: [
        {
          ...packet().observations[0]!,
          sourceEventKey: `${value}-delivered`,
          kind: "delivered",
          time: { kind: "date", value },
          carrierName: null,
          trackingNumber: null,
          rawStatus: "Synthetic delivered notice",
        },
      ],
      ...overrides,
    });
    let messages = 0;
    const mail = async (hrefs: readonly string[], bodyText: string | null) => {
      const messageId = `synthetic-lifecycle-${++messages}`;
      const checksum = await sha256Hex(messageId);
      await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        messageId,
        checksum,
        content: {
          snippet: null,
          bodyText,
          bodyHtml: `<p>Synthetic parcel notice</p>${hrefs
            .map(
              (href) =>
                `<a href="${href.replaceAll("&", "&amp;")}">Track package</a>`,
            )
            .join("")}`,
        },
      });
      const [message] = await getDb(ctx.db)
        .select()
        .from(email)
        .where(eq(email.messageId, messageId));
      return {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", message!.shortcode),
          checksum,
        },
        message: message!,
      } satisfies {
        source: RecordShipmentEvidenceInput["source"];
        message: typeof email.$inferSelect;
      };
    };
    const record = async (
      hrefs: readonly string[],
      parcel: ShipmentEvidence,
      siblings: ShipmentEvidence[] = [],
      bodyText: string | null = null,
    ) =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: (await mail(hrefs, bodyText)).source,
          purchaseId: null,
          shipments: [parcel, ...siblings],
        },
        ctx.actor,
      );
    const notice = async (
      hrefs: readonly string[],
      parcel: ShipmentEvidence,
      bodyText: string | null = null,
    ) => {
      const result = await record(hrefs, parcel, [], bodyText);
      expect(result.unresolvedPackages).toEqual([]);
      expect(result.shipmentIds).toHaveLength(1);
      return result.shipmentIds[0]!;
    };

    const id = "Ab3dEf7Gh";
    const shipped = await notice(
      [redirected(tracker(id))],
      trackingless(key(id)),
    );
    // A grouped notice names its other parcel too; the respelled key selects this one.
    await expect(
      notice(
        [tracker(id), tracker(id, 1)],
        trackingless(
          `amazon:000-0000001-0000001:shipmentId:${id}:packageIndex:0`,
          {},
          "2026-06-05",
        ),
      ),
    ).resolves.toBe(shipped);
    // The same parcel after a separate shipping period is not this Shipment.
    const reused = await notice(
      [tracker(id)],
      trackingless(key(id), {}, "2026-10-03"),
    );
    expect(reused).not.toBe(shipped);
    // June's Shipment no longer fits, so it is no rival to October's.
    await expect(
      notice([tracker(id)], trackingless(key(id), {}, "2026-10-05")),
    ).resolves.toBe(reused);
    // A split parcel, a key naming a parcel its source does not link, and another order.
    await expect(
      notice([tracker(id, 1)], trackingless(key(id, 1))),
    ).resolves.not.toBe(shipped);
    await expect(
      notice([tracker(id, 1)], trackingless(key(id))),
    ).resolves.not.toBe(shipped);
    const orderless = `shipmentId=Zz9yXw8Vu:packageIndex=0`;
    const firstOrder = await notice(
      [tracker("Zz9yXw8Vu")],
      trackingless(orderless),
    );
    await expect(
      notice(
        [tracker("Zz9yXw8Vu", 0, "000-0000002-0000002")],
        trackingless(orderless),
      ),
    ).resolves.not.toBe(firstOrder);

    // Counters, labels and order ids stay separate however they are spelled, including
    // when both sources retain the same tracker link the key does not name.
    for (const [stored, incoming] of [
      ["Shipment 1", "Shipment1"],
      ["Package1", "Package 1"],
      ["Delivery2", "delivery-2"],
      ["Parcel12", "Parcel12"],
      ["W123456789", "W123456789"],
      ["ORD-ABC12345", "ORD-ABC12345"],
      ["Order#A1B2C3D4", "order a1b2c3d4"],
      ["Shipment from Example", "Shipment from Example"],
      ["10000001-Example", "10000001-Example"],
    ] as const) {
      for (const hrefs of [[], [tracker("Kn4pQr7St")]]) {
        const first = await notice(hrefs, trackingless(stored));
        await expect(notice(hrefs, trackingless(incoming))).resolves.not.toBe(
          first,
        );
      }
    }
    // A tracking page retains no independent link in either direction.
    const paged = (
      await recordShipmentEvidence(
        ctx.db,
        capture("page-package", [trackingless(key("Pg5hJk2Lm"))]),
        ctx.actor,
      )
    ).shipmentIds[0];
    await expect(
      notice([tracker("Pg5hJk2Lm")], trackingless(key("Pg5hJk2Lm"))),
    ).resolves.not.toBe(paged);
    const pageAfterMail = await recordShipmentEvidence(
      ctx.db,
      capture("mail-package", [trackingless(key(id))]),
      ctx.actor,
    );
    expect(pageAfterMail.shipmentIds).not.toContain(shipped);

    // An unknown direction can join; a disagreeing direction stays separate.
    const inbound = await notice(
      [tracker("Rt6vBn3Cx")],
      trackingless(key("Rt6vBn3Cx")),
    );
    await expect(
      notice(
        [tracker("Rt6vBn3Cx")],
        trackingless(key("Rt6vBn3Cx"), { purpose: "unknown" }),
      ),
    ).resolves.toBe(inbound);
    const outgoing = trackingless(key("Rt6vBn3Cx"), { purpose: "outgoing" });
    const outbound = await notice([tracker("Rt6vBn3Cx")], outgoing);
    expect(outbound).not.toBe(inbound);
    await expect(notice([tracker("Rt6vBn3Cx")], outgoing)).resolves.toBe(
      outbound,
    );
    // An unknown direction now fits both: hold it, and still apply the tracked sibling.
    const held = await record(
      [tracker("Rt6vBn3Cx")],
      trackingless(key("Rt6vBn3Cx"), { purpose: "unknown" }),
      [packet("EXAMPLE-UNKNOWN-DIRECTION-SIBLING")],
    );
    expect(held.shipmentIds).toHaveLength(1);
    expect(held.shipmentIds).not.toContain(inbound);
    expect(held.shipmentIds).not.toContain(outbound);
    expect(held.unresolvedPackages).toEqual([
      {
        sourceShipmentKey: key("Rt6vBn3Cx"),
        reason: expect.stringContaining("cannot prove which nearby Shipment"),
      },
    ]);

    // Another member's package is not a candidate, and never refuses the tracked sibling.
    const seller = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Package Seller",
    });
    const otherMember = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const account = await createRepoIdentity(ctx, "vendorAccount", {
      vendorId: seller.output.id,
      ledgerPartyId: otherMember.output.id,
    });
    const foreignOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.output.id,
      vendorAccountId: account.output.id,
    });
    const householdOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.output.id,
    });
    const purchaseRow = async (shortcode: string) => {
      const [order] = await getDb(ctx.db)
        .select({ purchaseId: shipment.purchaseId })
        .from(shipment)
        .where(
          eq(shipment.shortcode, parseShortcodeFor("shipment", shortcode)),
        );
      return order!.purchaseId;
    };
    const unownedPackage = await notice(
      [tracker("Un8cMw4Dy")],
      trackingless(key("Un8cMw4Dy")),
    );
    await associateShipment(
      ctx.db,
      { shipmentId: unownedPackage, purchaseId: householdOrder.output.id },
      ctx.actor,
    );
    const householdPurchase = await purchaseRow(unownedPackage);
    await expect(
      notice([tracker("Un8cMw4Dy")], trackingless(key("Un8cMw4Dy"))),
    ).resolves.toBe(unownedPackage);
    await expect(purchaseRow(unownedPackage)).resolves.toBe(householdPurchase);
    // Another Purchase stays separate, and its Shipment then has no rival for that Purchase.
    const otherOrder = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller.output.id,
    });
    const underOtherOrder = async () =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: (await mail([tracker("Un8cMw4Dy")], null)).source,
          purchaseId: otherOrder.output.id,
          shipments: [trackingless(key("Un8cMw4Dy"))],
        },
        ctx.actor,
      );
    const separateOrder = (await underOtherOrder()).shipmentIds[0];
    expect(separateOrder).not.toBe(unownedPackage);
    expect((await underOtherOrder()).shipmentIds).toEqual([separateOrder]);

    const foreignShipment = await notice(
      [tracker("Fg7xVb5Ez")],
      trackingless(key("Fg7xVb5Ez")),
    );
    const [foreignPurchase] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.shortcode, foreignOrder.output.id));
    await updateShipmentWhere(
      ctx.db,
      { purchaseId: foreignPurchase!.id },
      eq(shipment.shortcode, foreignShipment),
    );
    const sibling = packet("EXAMPLE-OWNERSHIP-SIBLING");
    const withSibling = await record(
      [tracker("Fg7xVb5Ez")],
      trackingless(key("Fg7xVb5Ez")),
      [sibling],
    );
    expect(withSibling.shipmentIds).toHaveLength(2);
    expect(withSibling.shipmentIds).not.toContain(foreignShipment);
    expect(withSibling.unresolvedPackages).toEqual([]);
    // The foreign Shipment is no rival to the member's own package for this parcel.
    await expect(
      notice([tracker("Fg7xVb5Ez")], trackingless(key("Fg7xVb5Ez"))),
    ).resolves.toBe(withSibling.shipmentIds[0]);

    const foreignSource = await mail([tracker("Hj2yNq6Gw")], null);
    const foreignSourced = (
      await recordShipmentEvidence(
        ctx.db,
        {
          source: foreignSource.source,
          purchaseId: null,
          shipments: [trackingless(key("Hj2yNq6Gw"))],
        },
        ctx.actor,
      )
    ).shipmentIds[0];
    const [otherParty] = await getDb(ctx.db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(eq(ledgerParty.shortcode, otherMember.output.id));
    await getDb(ctx.db)
      .update(email)
      .set({ ledgerPartyId: otherParty!.id })
      .where(eq(email.id, foreignSource.message.id));
    await expect(
      notice([tracker("Hj2yNq6Gw")], trackingless(key("Hj2yNq6Gw"))),
    ).resolves.not.toBe(foreignSourced);

    // Identical item lists cannot tell a renumbered parcel from a second box: hold the
    // packet for review, commit its tracked sibling, and neither join nor duplicate.
    const itemList = (...lines: readonly string[]) =>
      lines.map((line) => `* ${line}\r\n  Quantity: 1`).join("\r\n\r\n");
    const groceries = itemList("Synthetic lemons", "Synthetic onion");
    const reordered = itemList("Synthetic onion", "Synthetic lemons");
    const shipmentCount = async () =>
      (await getDb(ctx.db).select({ id: shipment.id }).from(shipment)).length;
    const expectHeld = async (
      hrefs: readonly string[],
      parcelKey: string,
      unjoined: string,
      siblingNumber: string,
      list: string,
    ) => {
      const count = await shipmentCount();
      const result = await record(
        hrefs,
        trackingless(parcelKey),
        [packet(siblingNumber)],
        list,
      );
      expect(result.unresolvedPackages).toEqual([
        {
          sourceShipmentKey: parcelKey,
          reason: expect.stringContaining("cannot prove which nearby Shipment"),
        },
      ]);
      expect(result.shipmentIds).toHaveLength(1);
      expect(result.shipmentIds).not.toContain(unjoined);
      // Only the tracked sibling became a Shipment.
      expect(await shipmentCount()).toBe(count + 1);
    };
    const renumbered = "Mp4tYh9Bq";
    const dispatched = await notice(
      [tracker(renumbered, 2)],
      trackingless(key(renumbered, 2)),
      groceries,
    );
    // One compatible candidate is enough: a real renumbering and a second box look alike.
    await expectHeld(
      [tracker(renumbered, 0)],
      `amazon:order=000-0000001-0000001:shipmentId=${renumbered}:packageIndex=0`,
      dispatched,
      "EXAMPLE-RENUMBERED-SIBLING",
      reordered,
    );
    await expectHeld(
      [tracker(renumbered, 6)],
      key(renumbered, 6),
      dispatched,
      "EXAMPLE-SECOND-BOX-SIBLING",
      groceries,
    );
    // The retained parcel number and key still join their one Shipment normally.
    await expect(
      notice(
        [tracker(renumbered, 2)],
        trackingless(key(renumbered, 2)),
        groceries,
      ),
    ).resolves.toBe(dispatched);

    // No compatible candidate creates a separate Shipment as before.
    const separate = async (
      hrefs: readonly string[],
      parcelKey: string,
      list: string,
      overrides: Partial<ShipmentEvidence> = {},
      value = "2026-06-03",
    ) => {
      const result = await record(
        hrefs,
        trackingless(parcelKey, overrides, value),
        [],
        list,
      );
      expect(result.unresolvedPackages).toEqual([]);
      expect(result.shipmentIds).not.toContain(dispatched);
      return result.shipmentIds[0]!;
    };
    await separate(
      [tracker(renumbered, 1)],
      key(renumbered, 1),
      itemList("Synthetic lemons", "Synthetic limes"),
    );
    await separate(
      [tracker(renumbered, 3), tracker(renumbered, 4)],
      key(renumbered, 3),
      groceries,
    );
    await separate(
      [tracker(renumbered, 5, "000-0000002-0000002")],
      key(renumbered, 5),
      groceries,
    );
    const singleLine = itemList("Synthetic rice");
    await separate([tracker("Vc8dRs3Lk", 0)], key("Vc8dRs3Lk", 0), singleLine);
    await separate([tracker("Vc8dRs3Lk", 1)], key("Vc8dRs3Lk", 1), singleLine);
    // Period and direction filter a candidate before it can hold the packet.
    await separate(
      [tracker(renumbered, 7)],
      key(renumbered, 7),
      groceries,
      {},
      "2026-10-03",
    );
    await separate([tracker(renumbered, 8)], key(renumbered, 8), groceries, {
      purpose: "outgoing",
    });
    // So does another Purchase.
    const listedOrder = "Lt6wZc9Ks";
    const underOrder = async (index: number, purchaseId: string) =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: (await mail([tracker(listedOrder, index)], groceries)).source,
          purchaseId: parseShortcodeFor("purchase", purchaseId),
          shipments: [trackingless(key(listedOrder, index))],
        },
        ctx.actor,
      );
    const firstOrderBox = await underOrder(0, householdOrder.output.id);
    const secondOrderBox = await underOrder(1, otherOrder.output.id);
    expect(secondOrderBox.unresolvedPackages).toEqual([]);
    expect(secondOrderBox.shipmentIds).not.toEqual(firstOrderBox.shipmentIds);

    // An exact match beside an alternative with the same items is still no proof.
    const contested = "Bz5nGf2Wx";
    const altered = itemList("Synthetic lemons", "Synthetic basil");
    const elsewhere = await notice(
      [tracker(contested, 2)],
      trackingless(key(contested, 2)),
      groceries,
    );
    const exact = await separate(
      [tracker(contested, 0)],
      key(contested, 0),
      altered,
    );
    await expect(
      notice([tracker(contested, 0)], trackingless(key(contested, 0)), altered),
    ).resolves.toBe(exact);
    await expectHeld(
      [tracker(contested, 0)],
      key(contested, 0),
      exact,
      "EXAMPLE-CONTESTED-SIBLING",
      groceries,
    );
    expect(elsewhere).not.toBe(exact);
  });

  it("removes an extra reference only through an audited, keyed member correction", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const number = "EXAMPLE-EXTRA-EDIT";
    const falseCarrier = await createRepoIdentity(ctx, "vendor", {
      name: "SHP",
    });
    const handoff = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Handoff Carrier",
    });
    const hinted = (carrierName: string | null): ShipmentEvidence => {
      const base = packet(number);
      return {
        ...base,
        carrierName,
        sourceShipmentKey: null,
        observations: base.observations.map((observation) => ({
          ...observation,
          carrierName,
        })),
      };
    };
    const delivery = `Tracking ID: ${number}\nDelivery: SHP`;
    const source = capture("extra-edit", [hinted("SHP")], undefined, delivery);
    const code = (await recordShipmentEvidence(ctx.db, source, ctx.actor))
      .shipmentIds[0]!;
    const falseExtra = {
      carrierId: falseCarrier.output.id,
      carrierName: null,
      trackingNumber: number,
    };
    const genuine = {
      carrierId: handoff.output.id,
      carrierName: "Synthetic Handoff Carrier",
      trackingNumber: "EXAMPLE-EXTRA-HANDOFF",
    };
    await updateShipmentWhere(
      ctx.db,
      { extraTrackingNumbers: [falseExtra, genuine] },
      eq(shipment.shortcode, code),
    );
    const read = async () => {
      const [row] = await getDb(ctx.db)
        .select({
          id: shipment.id,
          carrierId: shipment.carrierId,
          purpose: shipment.purpose,
          extras: shipment.extraTrackingNumbers,
        })
        .from(shipment)
        .where(eq(shipment.shortcode, code));
      const entries = await getDb(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(eq(auditLog.entityId, row!.id))
        .orderBy(auditLog.createdAt, auditLog.id);
      return { ...row!, changes: entries.map(({ changes }) => changes) };
    };
    const update = (data: ShipmentUpdateData) =>
      executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
        action: "update",
        entity: "shipment",
        id: code,
        data,
      });
    const remove = (
      ...keys: ShipmentExtraTrackingNumberRemovals[number]["key"][]
    ) => keys.map((key) => ({ op: "remove" as const, key }));
    const falseKey = {
      trackingNumber: falseExtra.trackingNumber,
      carrierId: falseExtra.carrierId,
    };

    // Source intake establishes this handoff after the member's client read the list.
    const added = {
      carrierId: handoff.output.id,
      carrierName: "Synthetic Handoff Carrier",
      trackingNumber: "EXAMPLE-EXTRA-ADDED",
    };
    await recordShipmentEvidence(
      ctx.db,
      capture(
        "extra-added",
        [{ ...hinted(null), extraTrackingNumbers: [added] }],
        undefined,
        `Tracking ID: ${number}`,
      ),
      ctx.actor,
    );
    const concurrent = await read();
    expect(concurrent.extras).toEqual([falseExtra, genuine, added]);

    // Replacement lists, additions and the bulk resolver cannot reach the writer.
    for (const extraTrackingNumbers of [
      [genuine],
      [{ op: "add", key: falseKey }],
      [{ op: "replace", key: falseKey, value: {} }],
      [],
    ])
      await expect(
        // @ts-expect-error The update contract accepts only keyed removals.
        update({ extraTrackingNumbers }),
      ).rejects.toThrow("extraTrackingNumbers");
    await expect(
      executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
        action: "bulkUpdate",
        entity: "shipment",
        ids: [code],
        // @ts-expect-error The bulk contract omits this field.
        data: { extraTrackingNumbers: remove(falseKey) },
      }),
    ).rejects.toThrow("extraTrackingNumbers");

    for (const actor of [
      { ...ctx.actor, channel: "system" as const },
      { ...ctx.actor, runId: parseEntityId("run", crypto.randomUUID()) },
    ])
      await expect(
        editShipmentReferences(
          ctx.db,
          [
            {
              shipmentId: parseShortcodeFor("shipment", code),
              extraTrackingNumbers: remove(falseKey),
            },
          ],
          actor,
        ),
      ).rejects.toThrow("interactive member request");

    // A missing key refuses the whole update, with its carrier and purpose edits.
    for (const missing of [
      { trackingNumber: "EXAMPLE-EXTRA-GONE", carrierId: null },
      { trackingNumber: number, carrierId: handoff.output.id },
    ])
      await expect(
        update({
          purpose: "outgoing",
          carrierId: handoff.output.id,
          extraTrackingNumbers: remove(falseKey, missing),
        }),
      ).rejects.toThrow("nothing changed");
    expect(await read()).toEqual(concurrent);

    // A carrier edit that changes nothing leaves no audit row.
    await update({ carrierId: null });
    expect(await read()).toEqual(concurrent);

    await update({
      extraTrackingNumbers: remove({
        ...falseKey,
        trackingNumber: number.toLowerCase(),
      }),
    });
    const corrected = [genuine, added];
    const removal = await read();
    expect(removal.extras).toEqual(corrected);
    expect(removal.changes).toHaveLength(concurrent.changes.length + 1);
    expect(removal.changes).toEqual(
      expect.arrayContaining([
        ...concurrent.changes,
        {
          extraTrackingNumbers: {
            from: [falseExtra, genuine, added],
            to: corrected,
          },
        },
      ]),
    );

    // Neither retained nor fresh extraction of the Delivery field restores it.
    await recordShipmentEvidence(ctx.db, source, ctx.actor);
    expect(await read()).toEqual(removal);
    const fresh = await recordShipmentEvidence(
      ctx.db,
      capture("extra-edit", [hinted(null)], undefined, delivery),
      ctx.actor,
    );
    expect(fresh.insertedObservations).toBe(1);
    expect(await read()).toEqual({
      ...removal,
      carrierId: null,
      extras: corrected,
      changes: [
        ...removal.changes,
        {
          observationEvidence: {
            from: null,
            to: [expect.stringMatching(/^[a-f0-9]{64}$/u)],
          },
        },
      ],
    });
    await expect(
      update({ extraTrackingNumbers: remove(falseKey) }),
    ).rejects.toThrow("nothing changed");
  });

  it("reads a section heading above a Tracking ID label as no carrier", async () => {
    const fedex = await createRepoIdentity(ctx, "vendor", { name: "FedEx" });
    await createRepoIdentity(ctx, "vendor", { name: "UPS" });
    const number = "999988887777";
    const links = [
      {
        href: `https://www.fedex.com/apps/fedextrack?trknbr=${number}`,
        text: "Track",
      },
    ];
    const assess = (text: string) =>
      assessCarrierPacket(
        ctx.db,
        { trackingNumber: number, extraTrackingNumbers: [] },
        { texts: [text], links },
      );
    const heading = await assess(
      `Tracking details\nTracking ID\n${number}\nShipment details`,
    );
    expect(heading.explicit.map(({ claim }) => claim.carrierName)).toEqual([
      "FedEx",
    ]);
    expect(heading.primary).toMatchObject({ conflict: false });
    expect(heading.primary.carrier?.code).toBe(fedex.output.id);
    const handoff = await assess(`UPS Tracking ID ${number}`);
    expect(
      new Set(handoff.explicit.map(({ claim }) => claim.carrierName)),
    ).toEqual(new Set(["FedEx", "UPS"]));
    expect(handoff.primary).toMatchObject({ carrier: null, conflict: true });
    const literal = await assess(
      `Synthetic Relay Carrier\nTracking ID\n${number}`,
    );
    expect(literal.primary.conflict).toBe(true);
  });

  it.each([
    [
      "Amazon Shipping",
      "TBA123456789012",
      "Amazon Logistics Tracking Number: TBA123456789012",
    ],
    [
      "TForce",
      "990001234567",
      "Tracking Number: 990001234567\nCarrier: TForce",
    ],
    [
      "YunExpress",
      "YT0000123456789012",
      "Tracking ID: YT0000123456789012 | Shipped via YunExpress",
    ],
    [
      "UniUni",
      "UUS0000123456789012",
      "UniUni\nTracking Number\nUUS0000123456789012",
    ],
    [
      "Newgistics",
      "0000123456789012345678",
      "Tracking Number: 0000123456789012345678\nShipping Carrier: Newgistics",
    ],
  ])(
    "assigns %s from the retained attribution",
    async (name, number, content) => {
      await memberImportWorld(ctx.db, ctx.actor);
      const carrier = await createRepoIdentity(ctx, "vendor", { name });
      const input = capture(
        "explicit-carrier",
        [{ ...packet(number), carrierName: null }],
        undefined,
        content,
      );
      const result = await recordShipmentEvidence(ctx.db, input, ctx.actor);
      expect(result.unresolvedPackages).toEqual([]);
      expect(result.shipmentIds).toHaveLength(1);
      const [row] = await getDb(ctx.db)
        .select({ carrier: vendor.shortcode })
        .from(shipment)
        .innerJoin(vendor, eq(shipment.carrierId, vendor.id))
        .where(eq(shipment.shortcode, result.shipmentIds[0]!));
      expect(row?.carrier).toBe(carrier.output.id);
    },
  );

  it.each([
    [
      "X Delivery",
      "XLX00000000000001",
      "https://track.xdelivery.ai/XLX00000000000001",
    ],
    [
      "Roadrunner Transportation Systems",
      "000000001",
      "https://tools.rrts.com/LTLTrack/?searchValues=000000001",
    ],
  ])(
    "matches the exact %s link in a split order",
    async (name, trackingNumber, href) => {
      const carrier = await createRepoIdentity(ctx, "vendor", { name });
      const assess = (link: string) =>
        assessCarrierPacket(
          ctx.db,
          { trackingNumber, extraTrackingNumbers: [] },
          { texts: [], links: [{ href: link, text: "Delivered" }] },
        );
      expect((await assess(href)).primary.carrier?.code).toBe(
        carrier.output.id,
      );
      expect((await assess(href + "2")).primary.carrier).toBeNull();
      expect(
        (await assess(href.replace(/(https:\/\/[^/]+)/, "$1.example"))).primary
          .carrier,
      ).toBeNull();
    },
  );

  it("uses a retained Prestige parcel link even when tracking is pending", async () => {
    const prestige = await createRepoIdentity(ctx, "vendor", {
      name: "Prestige",
    });
    await createRepoIdentity(ctx, "vendor", { name: "TForce" });
    const number = "PX00001234";
    const href = `https://www.packagetrackr.com/track/Prestige/${number}`;
    const assess = (content: string, trackingNumber = number, url?: string) =>
      assessCarrierPacket(
        ctx.db,
        { trackingNumber, extraTrackingNumbers: [] },
        carrierCaptureEvidence({
          source: { kind: "tracking_page", content, url },
        }),
      );
    const page = `<p>Info Pending</p><a href="${href}">Track package</a>`;
    expect((await assess(page)).primary.carrier?.code).toBe(prestige.output.id);
    expect(
      (await assess(`<p>${number}</p><p>Info Pending</p>`, number, href))
        .primary.carrier?.code,
    ).toBe(prestige.output.id);
    expect(
      (await assess("<p>Info Pending</p>", number, href)).primary.carrier,
    ).toBeNull();
    expect((await assess(page, "PX000012345")).primary.carrier).toBeNull();
    const alternate = page.replaceAll(number, "PI00001234");
    expect((await assess(alternate, "PI00001234")).primary.carrier?.code).toBe(
      prestige.output.id,
    );
    const lookalike = page.replace(
      "packagetrackr.com",
      "packagetrackr.com.example",
    );
    expect((await assess(lookalike)).primary.carrier).toBeNull();
    expect(
      (await assess("TForce order\nTracking Number: " + number)).primary
        .carrier,
    ).toBeNull();
    expect(
      (await assess("Tracking Number: " + number + "\nCarrier: not Prestige"))
        .primary.carrier,
    ).toBeNull();
    expect(
      (
        await assess(
          `${page}<p>Tracking Number: ${number}<br>Carrier: TForce</p>`,
        )
      ).primary,
    ).toEqual({ carrier: null, conflict: true });
  });

  it("keeps explicit source package reassignment through subsequent replay", async () => {
    const input = capture("misassociated");
    const source = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    const target = await recordShipmentEvidence(
      ctx.db,
      capture("correct-package", [packet("EXAMPLE-CORRECT")]),
      ctx.actor,
    );
    const report = await readShipmentTimeline(ctx.db, source.shipmentIds[0]!);
    const sourcePackageId = report.observations[0]?.sourcePackageId;
    if (!sourcePackageId)
      throw new Error("Synthetic source package identity missing");
    await reassignShipmentEvidence(
      ctx.db,
      { sourcePackageId, targetShipmentId: target.shipmentIds[0] },
      ctx.actor,
    );
    const replay = await recordShipmentEvidence(ctx.db, input, ctx.actor);
    expect(replay.shipmentIds).toEqual(target.shipmentIds);
    expect(
      (await readShipmentTimeline(ctx.db, target.shipmentIds[0]!)).observations,
    ).toHaveLength(2);
  });

  it("converges from the current Email index after ignoring a stale order key", async () => {
    const { party, vendor: merchant } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const checksum = "a".repeat(64);
    const original = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: merchant.id,
      messageId: "changed-order-email",
      checksum,
      bodyText: "Your parcel is on the way. Tracking SYN-PARCEL-9000.",
    });
    const q = getDb(ctx.db);
    const [message] = await q
      .select()
      .from(email)
      .where(eq(email.orderMailId, original.id));
    const input: RecordShipmentEvidenceInput = {
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", message!.shortcode),
        checksum,
      },
      purchaseId: null,
      shipments: [packet("SYN-PARCEL-9000")],
    };
    const { shipmentIds } = await recordShipmentEvidence(
      ctx.db,
      input,
      ctx.actor,
    );
    const readParcel = async () => {
      const [row] = await q
        .select({ purchaseId: shipment.purchaseId, orderId: shipment.orderId })
        .from(shipment)
        .where(eq(shipment.shortcode, shipmentIds[0]!));
      return row!;
    };
    // The parcel may have taken its tracking number as a label. The test
    // starts with no merchant order number so only Email evidence can link it.
    await updateShipmentWhere(
      ctx.db,
      { orderId: null },
      eq(shipment.shortcode, shipmentIds[0]!),
    );
    const bookReceipt = (orderId: string) =>
      insertWithShortcode(ctx.db, "purchase", {
        vendorId: merchant.id,
        purchaserOverrideId: party.id,
        orderId,
        date: "2026-06-03",
      });
    const oldOrder = await bookReceipt("SYN-OLD-301");
    const currentOrder = await bookReceipt("SYN-NEW-302");
    const index = (orderId: string, mailKeysChecksum: string) =>
      q
        .update(email)
        .set({ orderKeys: [orderId], mailKeysChecksum })
        .where(eq(email.id, message!.id));
    await index(oldOrder.orderId!, "b".repeat(64));
    expect(await convergeShipmentsPage(ctx.db, null)).toMatchObject({
      linked: false,
    });
    expect(await readParcel()).toEqual({ purchaseId: null, orderId: null });

    await index(currentOrder.orderId!, checksum);
    expect(await convergeShipmentsPage(ctx.db, null)).toMatchObject({
      linked: true,
    });
    expect(await readParcel()).toEqual({
      purchaseId: currentOrder.id,
      orderId: currentOrder.orderId,
    });
  });

  it("links a split shipment through a sibling Shipment's orderId when the Purchase has no orderId yet", async () => {
    const merchant = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Split Merchant",
    });
    const orderless = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: merchant.id,
      date: "2026-11-29",
      orderId: null,
    });
    await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic box 1",
      purchaseId: orderless.id,
      orderId: "SYN-SPLIT-42",
    });
    const box2 = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic box 2",
      purchaseId: null,
      orderId: "SYN-SPLIT-42",
    });

    const numbered = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: merchant.id,
      date: "2026-11-29",
      orderId: "SYN-EXPLICIT-99",
    });
    await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic mismatched sibling",
      purchaseId: numbered.id,
      orderId: "SYN-CONFLICT-77",
    });
    const unlinkedConflict = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic conflict candidate",
      purchaseId: null,
      orderId: "SYN-CONFLICT-77",
    });

    await convergeShipmentsPage(ctx.db, null);

    const rows = await getDb(ctx.db)
      .select({ id: shipment.id, purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(inArray(shipment.id, [box2.id, unlinkedConflict.id]));
    const byId = new Map(rows.map((row) => [row.id, row.purchaseId]));
    expect(byId.get(box2.id)).toBe(orderless.id);
    expect(byId.get(unlinkedConflict.id)).toBeNull();

    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Split Member",
      kind: "member",
    });
    const matched = await readKeyedOrderTargets(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: merchant.id,
      orderKeys: ["SYN-SPLIT-42"],
    });
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({
      purchaseId: orderless.shortcode,
      orderId: "SYN-SPLIT-42",
    });
    expect(
      await readKeyedOrderTargets(ctx.db, {
        ledgerPartyId: party.id,
        vendorId: merchant.id,
        orderKeys: ["SYN-CONFLICT-77"],
      }),
    ).toEqual([]);
  });
});
