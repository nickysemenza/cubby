import { buildFiltersFromManifest } from "@cubby/schemas/entity-definitions/list-filters";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import {
  FILTER_ANY,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
} from "@cubby/schemas/filter-sentinel-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { PlotDrillTarget } from "@cubby/schemas/plot";
import { UNRESOLVABLE_ENTITY_FILTER } from "@cubby/schemas/values/filter";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
} from "~/domains/shipment/server/repo/shipment-vendor";
import { groupPathFilters } from "~/entity/entity-list/group-drill-down";
import { filterGetterFromColumnFilters } from "~/entity/filters";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { parseEntityListInput } from "~/entity/model/list-contracts";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  email,
  entityAttachment,
  expense,
  shipmentItem,
  vendor,
} from "~/server/db/schema";
import { refreshDerivedForWrite } from "~/server/generic/derived/service/refresh";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { drillListFilters } from "../../ui/plot-format";
import { executePlotQuery } from "../engine";
import { OTHER_BUCKET } from "../fold";
import { executePlotShipmentRows } from "../shipment-rows";

describe("shipment.count vendor multiple-merchants grouping, drills, and timing parity", () => {
  const ctx = withTestDb();

  async function readDrillShipmentIds(
    drill: PlotDrillTarget | null | undefined,
    range: { start: string; end: string },
  ) {
    expect(drill).toBeTruthy();
    const listFilters = drillListFilters(drill!, range);
    const byId = new Map(listFilters.map((f) => [f.id, f.value]));
    const rawFilters = buildFiltersFromManifest(
      generatedEntityFilterCodecs.shipment,
      (columnId) => byId.get(columnId),
    );
    const parsed = parseEntityListInput("shipment", {
      entity: "shipment",
      filters: rawFilters,
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    return shipmentScaffold.read(ctx.db, {
      filters: parsed.filters,
      pagination: { pageIndex: 0, pageSize: 50 },
      sorts: [],
      readIntent: "page",
    });
  }

  it("reconciles live-vendor union across shipment.count, chart-to-list/pivot drills, timing rows, and restored direct-seller list semantics", async () => {
    const carrier = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Carrier One",
    });
    const vendorAlpha = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merchant Alpha",
      orderEmailSenders: ["orders@synthetic-alpha.example"],
      orderEmailSenderPolicies: {
        "orders@synthetic-alpha.example": "confirmed",
      },
    });
    const vendorBeta = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merchant Beta",
    });
    const betaLogoKey = "synthetic/vendor-beta-logo.png";
    const betaLogoImage = await insertFieldsFixture(ctx.db, "image", {
      key: betaLogoKey,
      filename: "vendor-beta-logo.png",
      contentType: "image/png",
      size: 128,
      status: "UPLOADED",
    });
    await insertAndReturn(ctx.db, entityAttachment, {
      entityId: vendorBeta.id,
      entityKind: "vendor",
      imageId: betaLogoImage.id,
      role: "logo",
    });
    const vendorGamma = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merchant Gamma",
    });
    const vendorDeleted = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Deleted Merchant",
    });
    const purchaseDeletedVendor = await insertFieldsFixture(
      ctx.db,
      "purchase",
      {
        vendorId: vendorDeleted.id,
        date: "2026-04-02",
      },
    );
    const expenseDeletedVendor = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic Deleted Vendor Line",
      lineKind: "principal",
      costType: "materials",
      date: "2026-04-02",
      purchaseId: purchaseDeletedVendor.id,
      cost: 500n,
    });
    await getDb(ctx.db)
      .update(vendor)
      .set({ deletedAt: new Date("2026-04-03T00:00:00Z") })
      .where(eq(vendor.id, vendorDeleted.id));
    const itemProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Parcel Item One",
    });
    const itemProductTwo = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Parcel Item Two",
    });

    const purchaseAlpha = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorAlpha.id,
      date: "2026-04-02",
    });
    const purchaseBeta = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorBeta.id,
      date: "2026-04-02",
    });
    const purchaseGamma = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorGamma.id,
      date: "2026-04-02",
    });

    const expenseAlpha = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic Alpha Line",
      lineKind: "principal",
      costType: "materials",
      date: "2026-04-02",
      purchaseId: purchaseAlpha.id,
      cost: 1200n,
    });
    const expenseBeta = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic Beta Line",
      lineKind: "principal",
      costType: "materials",
      date: "2026-04-02",
      purchaseId: purchaseBeta.id,
      cost: 1800n,
    });
    const expenseGamma = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic Gamma Line",
      lineKind: "principal",
      costType: "materials",
      date: "2026-04-02",
      purchaseId: purchaseGamma.id,
      cost: 2400n,
    });
    const deletedExpenseAlpha = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic Deleted Alpha Line",
      lineKind: "principal",
      costType: "materials",
      date: "2026-04-02",
      purchaseId: purchaseAlpha.id,
      cost: 900n,
    });
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date("2026-04-03T00:00:00Z") })
      .where(eq(expense.id, deletedExpenseAlpha.id));

    const recordShipment = async (
      key: string,
      day: string,
      kind: "delivered" | "in_transit",
      purchaseShortcode: string | null,
    ) => {
      const recorded = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/package",
            externalKey: key,
            capturedAt: "2026-08-01T16:00:00Z",
            content: key,
          },
          purchaseId: purchaseShortcode
            ? parseShortcodeFor("purchase", purchaseShortcode)
            : null,
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: key,
              distinctPackageEvidence: null,
              carrierId: carrier.shortcode,
              carrierName: null,
              trackingNumber: key,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: "scan",
                  kind,
                  timeBasis: "stated_event",
                  time: { kind: "instant", value: `${day}T18:00:00Z` },
                  rawStatus: "Synthetic scan",
                  location: null,
                  carrierId: carrier.shortcode,
                  carrierName: null,
                  trackingNumber: key,
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
      const shortcode = recorded.shipmentIds[0]!;
      const resolved = await resolveLiveShortcodes(
        ctx.db,
        [shortcode],
        "shipment",
      );
      return { shortcode, id: resolved.get(shortcode)! };
    };

    // S1: direct purchase Alpha only -> Alpha
    const s1 = await recordShipment(
      "SYNTH-MV-01",
      "2026-04-05",
      "delivered",
      purchaseAlpha.shortcode,
    );
    // S2: direct purchase Alpha + item purchase Alpha -> still single merchant Alpha
    const s2 = await recordShipment(
      "SYNTH-MV-02",
      "2026-04-06",
      "in_transit",
      purchaseAlpha.shortcode,
    );
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: s2.id,
      productId: itemProduct.id,
      expenseId: expenseAlpha.id,
      quantity: 1,
    });
    // S3: direct purchase Alpha + item purchase Beta -> Multiple merchants
    const s3 = await recordShipment(
      "SYNTH-MV-03",
      "2026-04-07",
      "delivered",
      purchaseAlpha.shortcode,
    );
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: s3.id,
      productId: itemProduct.id,
      expenseId: expenseBeta.id,
      quantity: 1,
    });
    // S4: no direct purchase + item purchases Beta & Gamma -> Multiple merchants
    const s4 = await recordShipment(
      "SYNTH-MV-04",
      "2026-04-08",
      "in_transit",
      null,
    );
    await getDb(ctx.db)
      .insert(shipmentItem)
      .values([
        {
          shipmentId: s4.id,
          productId: itemProduct.id,
          expenseId: expenseBeta.id,
          quantity: 1,
        },
        {
          shipmentId: s4.id,
          productId: itemProductTwo.id,
          expenseId: expenseGamma.id,
          quantity: 1,
        },
      ]);
    // S5: no direct purchase + single item purchase Beta -> Beta
    const s5 = await recordShipment(
      "SYNTH-MV-05",
      "2026-04-09",
      "delivered",
      null,
    );
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: s5.id,
      productId: itemProduct.id,
      expenseId: expenseBeta.id,
      quantity: 1,
    });
    // S6: unresolved (no direct purchase, no item purchase) -> No vendor
    const s6 = await recordShipment(
      "SYNTH-MV-06",
      "2026-04-10",
      "delivered",
      null,
    );
    // S7: direct purchase Gamma + soft-deleted item expense Alpha + item with soft-deleted vendor -> Gamma
    const s7 = await recordShipment(
      "SYNTH-MV-07",
      "2026-04-11",
      "delivered",
      purchaseGamma.shortcode,
    );
    await getDb(ctx.db)
      .insert(shipmentItem)
      .values([
        {
          shipmentId: s7.id,
          productId: itemProduct.id,
          expenseId: deletedExpenseAlpha.id,
          quantity: 1,
        },
        {
          shipmentId: s7.id,
          productId: itemProductTwo.id,
          expenseId: expenseDeletedVendor.id,
          quantity: 1,
        },
      ]);
    // S8: capture-inferred seller Alpha (no direct purchase) + item purchase Beta -> Multiple merchants
    const captureParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Capture Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const captureChecksum = "a".repeat(64);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: captureParty.id,
      messageId: "synthetic-alpha-capture@example",
      sender: "orders@synthetic-alpha.example",
      subject: "Your synthetic order shipped",
      checksum: captureChecksum,
      bodyText: "Tracking SYNTH-MV-08 is on the way.",
    });
    const [captureEmail] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.messageId, "synthetic-alpha-capture@example"));
    const recordedS8 = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", captureEmail!.shortcode),
          checksum: captureChecksum,
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "SYNTH-MV-08",
            distinctPackageEvidence: null,
            carrierId: carrier.shortcode,
            carrierName: null,
            trackingNumber: "SYNTH-MV-08",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "scan",
                kind: "delivered",
                timeBasis: "stated_event",
                time: { kind: "instant", value: "2026-04-12T18:00:00Z" },
                rawStatus: "Synthetic scan",
                location: null,
                carrierId: carrier.shortcode,
                carrierName: null,
                trackingNumber: "SYNTH-MV-08",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const s8Shortcode = recordedS8.shipmentIds[0]!;
    const s8Resolved = await resolveLiveShortcodes(
      ctx.db,
      [s8Shortcode],
      "shipment",
    );
    const s8 = { shortcode: s8Shortcode, id: s8Resolved.get(s8Shortcode)! };
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: s8.id,
      productId: itemProduct.id,
      expenseId: expenseBeta.id,
      quantity: 1,
    });

    // Prior-period multi-merchant shipment (March) for compare alignment
    const sPrior = await recordShipment(
      "SYNTH-MV-PRIOR",
      "2026-03-15",
      "delivered",
      purchaseAlpha.shortcode,
    );
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: sPrior.id,
      productId: itemProduct.id,
      expenseId: expenseBeta.id,
      quantity: 1,
    });

    const allShipments = [s1, s2, s3, s4, s5, s6, s7, s8, sPrior];
    await refreshDerivedForWrite(ctx.db, derivedComputes, [
      {
        table: "Shipment",
        ids: allShipments.map((s) => s.id),
        columns: ["createdAt"],
        created: true,
      },
    ]);

    const dateFrom = "2026-04-01";
    const dateTo = "2026-04-30";
    const range = { start: dateFrom, end: dateTo };
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;

    // 1. Additive vendor breakdown with compare (including capture-inferred + item multi-merchant)
    const byVendor = await executePlotQuery(
      context,
      {
        dateFrom,
        dateTo,
        granularity: "month",
        compare: "previous_period",
        series: [{ metric: "shipment.count", groupBy: "vendor" }],
      },
      { loadCoachingOverview: vi.fn() },
    );

    const rollup = byVendor.series.find((s) => s.role === "rollup");
    expect(rollup?.count).toBe(8);
    expect(rollup?.compareTotal).toBe(1);

    const leafSeries = byVendor.series.filter((s) => s.role !== "rollup");
    // Each shipment is counted exactly once across all groups.
    expect(leafSeries.reduce((sum, s) => sum + (s.count ?? 0), 0)).toBe(8);

    const multiSeries = byVendor.series.find(
      (s) => s.breakdownKey === SHIPMENT_MULTIPLE_MERCHANTS_KEY,
    );
    expect(multiSeries).toMatchObject({
      role: "named",
      label: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
      count: 3,
      total: 3,
      values: [3],
      compareTotal: 1,
      compareValues: [1],
      additive: true,
    });
    expect(multiSeries?.drill).toMatchObject({
      entity: "shipment",
      pivotGroupBy: "merchantGroupId",
      filters: [
        {
          id: "merchantGroupId",
          value: [
            FILTER_ANY,
            ...[
              vendorAlpha.shortcode,
              vendorBeta.shortcode,
              vendorGamma.shortcode,
            ]
              .sort((a, b) => a.localeCompare(b))
              .map((code) => `${FILTER_NOT_PREFIX}${code}`),
          ],
        },
      ],
    });

    const alphaSeries = byVendor.series.find(
      (s) => s.breakdownKey === vendorAlpha.shortcode,
    );
    const betaSeries = byVendor.series.find(
      (s) => s.breakdownKey === vendorBeta.shortcode,
    );
    const gammaSeries = byVendor.series.find(
      (s) => s.breakdownKey === vendorGamma.shortcode,
    );
    const unresolvedSeries = byVendor.series.find(
      (s) => s.breakdownKey === FILTER_NONE,
    );

    expect(alphaSeries).toMatchObject({
      label: "Synthetic Merchant Alpha",
      count: 2,
    });
    // Single item-only shipment (S5) must resolve Beta's label, not NULL/direct seller.
    expect(betaSeries).toMatchObject({
      label: "Synthetic Merchant Beta",
      count: 1,
    });
    expect(gammaSeries).toMatchObject({
      label: "Synthetic Merchant Gamma",
      count: 1,
    });
    expect(unresolvedSeries).toMatchObject({
      role: "unresolved",
      count: 1,
      total: 1,
      values: [1],
    });

    // Verify exact chart-to-list drill for every group through the real filter codec + schema + scaffold,
    // while keeping direct-seller read fields intact on the returned rows.
    const multiDrill = await readDrillShipmentIds(multiSeries?.drill, range);
    expect(multiDrill.count).toBe(3);
    expect(multiDrill.data.map((row) => row.id).sort()).toEqual(
      [s3.shortcode, s4.shortcode, s8.shortcode].sort(),
    );
    const multiRowById = new Map(multiDrill.data.map((row) => [row.id, row]));
    expect(multiRowById.get(s3.shortcode)).toMatchObject({
      vendorId: vendorAlpha.shortcode,
      vendorName: "Synthetic Merchant Alpha",
    });
    expect(multiRowById.get(s4.shortcode)).toMatchObject({
      vendorId: null,
      vendorName: null,
    });
    expect(multiRowById.get(s8.shortcode)).toMatchObject({
      vendorId: vendorAlpha.shortcode,
      vendorName: "Synthetic Merchant Alpha",
    });

    const alphaDrill = await readDrillShipmentIds(alphaSeries?.drill, range);
    expect(alphaDrill.count).toBe(2);
    expect(alphaDrill.data.map((row) => row.id).sort()).toEqual(
      [s1.shortcode, s2.shortcode].sort(),
    );

    const betaDrill = await readDrillShipmentIds(betaSeries?.drill, range);
    expect(betaDrill.count).toBe(1);
    expect(betaDrill.data.map((row) => row.id)).toEqual([s5.shortcode]);

    const gammaDrill = await readDrillShipmentIds(gammaSeries?.drill, range);
    expect(gammaDrill.count).toBe(1);
    expect(gammaDrill.data.map((row) => row.id)).toEqual([s7.shortcode]);

    const unresolvedDrill = await readDrillShipmentIds(
      unresolvedSeries?.drill,
      range,
    );
    expect(unresolvedDrill.count).toBe(1);
    expect(unresolvedDrill.data.map((row) => row.id)).toEqual([s6.shortcode]);

    // 2. When topN folds tail groups into Other, counts and drills remain exact and additive.
    const topOne = await executePlotQuery(
      context,
      {
        dateFrom,
        dateTo,
        granularity: "month",
        compare: "none",
        series: [{ metric: "shipment.count", groupBy: "vendor", topN: 1 }],
      },
      { loadCoachingOverview: vi.fn() },
    );
    const keptTop = topOne.series.find((s) => s.role === "named");
    const otherSeries = topOne.series.find((s) => s.role === "other");
    const topUnresolved = topOne.series.find((s) => s.role === "unresolved");
    expect(keptTop?.breakdownKey).toBe(SHIPMENT_MULTIPLE_MERCHANTS_KEY);
    expect(keptTop?.count).toBe(3);
    expect(otherSeries?.breakdownKey).toBe(OTHER_BUCKET);
    expect(otherSeries?.count).toBe(4);
    expect(topUnresolved?.count).toBe(1);

    const keptDrill = await readDrillShipmentIds(keptTop?.drill, range);
    expect(keptDrill.count).toBe(3);
    expect(keptDrill.data.map((row) => row.id).sort()).toEqual(
      [s3.shortcode, s4.shortcode, s8.shortcode].sort(),
    );
    const otherDrill = await readDrillShipmentIds(otherSeries?.drill, range);
    expect(otherDrill.count).toBe(4);
    expect(otherDrill.data.map((row) => row.id).sort()).toEqual(
      [s1.shortcode, s2.shortcode, s5.shortcode, s7.shortcode].sort(),
    );
    const topUnresolvedDrill = await readDrillShipmentIds(
      topUnresolved?.drill,
      range,
    );
    expect(topUnresolvedDrill.count).toBe(1);
    expect(topUnresolvedDrill.data.map((row) => row.id)).toEqual([
      s6.shortcode,
    ]);
    expect(
      [
        ...keptDrill.data.map((row) => row.id),
        ...otherDrill.data.map((row) => row.id),
        ...topUnresolvedDrill.data.map((row) => row.id),
      ].sort(),
    ).toEqual(
      [
        s1.shortcode,
        s2.shortcode,
        s3.shortcode,
        s4.shortcode,
        s5.shortcode,
        s6.shortcode,
        s7.shortcode,
        s8.shortcode,
      ].sort(),
    );

    // Complement filter (used when Other folds Multiple merchants alongside single merchants)
    // matches all non-Alpha assigned merchant groups while keeping Unknown (S6) excluded.
    const otherWithMultiDrill = await readDrillShipmentIds(
      {
        entity: "shipment",
        filters: [
          {
            id: "merchantGroupId",
            value: [FILTER_ANY, `${FILTER_NOT_PREFIX}${vendorAlpha.shortcode}`],
          },
        ],
        supportsPivot: true,
        pivotGroupBy: "merchantGroupId",
        dateFilterId: "activityDate",
      },
      range,
    );
    expect(otherWithMultiDrill.count).toBe(5);
    expect(otherWithMultiDrill.data.map((row) => row.id).sort()).toEqual(
      [
        s3.shortcode,
        s4.shortcode,
        s5.shortcode,
        s7.shortcode,
        s8.shortcode,
      ].sort(),
    );

    // 3. Multi-dimensional pivot: vendor -> shipmentStatus keeps Multiple merchants
    //    additive across delivered (S3, S8) and in_transit (S4) and drills accurately.
    const multiDim = await executePlotQuery(
      context,
      {
        dateFrom,
        dateTo,
        granularity: "month",
        compare: "none",
        series: [
          {
            metric: "shipment.count",
            dimensions: ["vendor", "shipmentStatus"],
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );
    const multiDelivered = multiDim.series.find(
      (s) =>
        s.path?.length === 2 &&
        s.path[0]?.key === SHIPMENT_MULTIPLE_MERCHANTS_KEY &&
        s.path[1]?.key === "delivered",
    );
    const multiInTransit = multiDim.series.find(
      (s) =>
        s.path?.length === 2 &&
        s.path[0]?.key === SHIPMENT_MULTIPLE_MERCHANTS_KEY &&
        s.path[1]?.key === "in_transit",
    );
    expect(multiDelivered?.count).toBe(2);
    expect(multiInTransit?.count).toBe(1);

    const multiDeliveredDrill = await readDrillShipmentIds(
      multiDelivered?.drill,
      range,
    );
    expect(multiDeliveredDrill.count).toBe(2);
    expect(multiDeliveredDrill.data.map((row) => row.id).sort()).toEqual(
      [s3.shortcode, s8.shortcode].sort(),
    );

    const multiInTransitDrill = await readDrillShipmentIds(
      multiInTransit?.drill,
      range,
    );
    expect(multiInTransitDrill.count).toBe(1);
    expect(multiInTransitDrill.data.map((row) => row.id)).toEqual([
      s4.shortcode,
    ]);

    // 4. General shipment list semantics (Blocker B): vendorId filters and reads
    //    preserve the direct seller so multi-merchant shipments (S3, S8) are never hidden.
    const alphaListFilters = parseEntityListInput("shipment", {
      entity: "shipment",
      filters: {
        activityDateFrom: dateFrom,
        activityDateTo: dateTo,
        vendorId: [vendorAlpha.shortcode],
      },
      pagination: { pageIndex: 0, pageSize: 50 },
    }).filters;
    const alphaList = await shipmentScaffold.read(ctx.db, {
      filters: alphaListFilters,
      pagination: { pageIndex: 0, pageSize: 50 },
      sorts: [],
      readIntent: "page",
    });
    expect(alphaList.count).toBe(4);
    expect(alphaList.data.map((row) => row.id).sort()).toEqual(
      [s1.shortcode, s2.shortcode, s3.shortcode, s8.shortcode].sort(),
    );
    for (const row of alphaList.data) {
      expect(row.vendorId).toBe(vendorAlpha.shortcode);
      expect(row.vendorName).toBe("Synthetic Merchant Alpha");
    }

    // Standalone Shipments grouped list groups by direct seller without sentinel leakage.
    const aprilFilters = parseEntityListInput("shipment", {
      entity: "shipment",
      filters: {
        activityDateFrom: dateFrom,
        activityDateTo: dateTo,
      },
      pagination: { pageIndex: 0, pageSize: 50 },
    }).filters;

    const standaloneGrouped = await shipmentScaffold.read(ctx.db, {
      filters: withListGroupBy(aprilFilters, [{ key: "vendorId" }]),
      pagination: { pageIndex: 0, pageSize: 50 },
      sorts: [{ orderBy: "vendorId", direction: "asc" }],
      readIntent: "page",
    });

    expect(standaloneGrouped.count).toBe(8);
    expect(standaloneGrouped.membershipCount).toBe(8);
    expect(
      (standaloneGrouped.groups ?? []).reduce((sum, g) => sum + g.count, 0),
    ).toBe(8);

    const groupByKey = new Map(
      (standaloneGrouped.groups ?? []).map((g) => [g.path[0], g]),
    );
    expect(groupByKey.has(SHIPMENT_MULTIPLE_MERCHANTS_KEY)).toBe(false);
    expect(groupByKey.get(vendorAlpha.shortcode)).toMatchObject({
      path: [vendorAlpha.shortcode],
      label: "Synthetic Merchant Alpha",
      count: 4,
    });
    expect(groupByKey.get(vendorGamma.shortcode)).toMatchObject({
      path: [vendorGamma.shortcode],
      label: "Synthetic Merchant Gamma",
      count: 1,
    });
    expect(groupByKey.get(FILTER_NONE)).toMatchObject({
      path: [FILTER_NONE],
      label: "Unassigned",
      count: 3,
    });

    // Chart-to-pivot grouping by merchantGroupId preserves exclusive merchant buckets,
    // including single item-only Beta, Multiple merchants sentinel, and Unknown.
    const merchantPivotGrouped = await shipmentScaffold.read(ctx.db, {
      filters: withListGroupBy(aprilFilters, [{ key: "merchantGroupId" }]),
      pagination: { pageIndex: 0, pageSize: 50 },
      sorts: [],
      readIntent: "page",
    });

    expect(merchantPivotGrouped.count).toBe(8);
    expect(merchantPivotGrouped.membershipCount).toBe(8);
    expect(
      (merchantPivotGrouped.groups ?? []).reduce((sum, g) => sum + g.count, 0),
    ).toBe(8);

    const merchantGroupByKey = new Map(
      (merchantPivotGrouped.groups ?? []).map((g) => [g.path[0], g]),
    );
    expect(merchantGroupByKey.get(vendorAlpha.shortcode)).toMatchObject({
      path: [vendorAlpha.shortcode],
      label: "Synthetic Merchant Alpha",
      count: 2,
    });
    expect(merchantGroupByKey.get(vendorBeta.shortcode)).toMatchObject({
      path: [vendorBeta.shortcode],
      label: "Synthetic Merchant Beta",
      count: 1,
    });
    expect(merchantGroupByKey.get(vendorGamma.shortcode)).toMatchObject({
      path: [vendorGamma.shortcode],
      label: "Synthetic Merchant Gamma",
      count: 1,
    });
    expect(
      merchantGroupByKey.get(SHIPMENT_MULTIPLE_MERCHANTS_KEY),
    ).toMatchObject({
      path: [SHIPMENT_MULTIPLE_MERCHANTS_KEY],
      label: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
      count: 3,
    });
    expect(merchantGroupByKey.get(FILTER_NONE)).toMatchObject({
      path: [FILTER_NONE],
      label: "Unassigned",
      count: 1,
    });

    // Drilling any merchantGroupId pivot cell through groupPathFilters ->
    // filter manifest -> list contract -> PG scaffold returns the exact cell records,
    // including the declared Multiple merchants sentinel, without broadening vendorId.
    const pivotContext = {
      groupBy: [{ key: "merchantGroupId" }],
      grouping: generatedEntityListFields.shipment.grouping,
      fields: generatedEntityFilterCodecs.shipment,
      groups: merchantPivotGrouped.groups ?? [],
    };
    const readPivotDrill = async (path: readonly string[]) => {
      const drilled = groupPathFilters(pivotContext, path);
      expect(drilled).toBeDefined();
      const rawFilters = buildFiltersFromManifest(
        generatedEntityFilterCodecs.shipment,
        filterGetterFromColumnFilters([
          { id: "activityDate", value: `${dateFrom}..${dateTo}` },
          ...(drilled ?? []),
        ]),
      );
      const parsed = parseEntityListInput("shipment", {
        entity: "shipment",
        filters: rawFilters,
        pagination: { pageIndex: 0, pageSize: 50 },
      });
      return shipmentScaffold.read(ctx.db, {
        filters: parsed.filters,
        pagination: { pageIndex: 0, pageSize: 50 },
        sorts: [],
        readIntent: "page",
      });
    };

    const pivotMultiDrill = await readPivotDrill([
      SHIPMENT_MULTIPLE_MERCHANTS_KEY,
    ]);
    expect(pivotMultiDrill.count).toBe(3);
    expect(pivotMultiDrill.data.map((row) => row.id).sort()).toEqual(
      [s3.shortcode, s4.shortcode, s8.shortcode].sort(),
    );

    const pivotAlphaDrill = await readPivotDrill([vendorAlpha.shortcode]);
    expect(pivotAlphaDrill.count).toBe(2);
    expect(pivotAlphaDrill.data.map((row) => row.id).sort()).toEqual(
      [s1.shortcode, s2.shortcode].sort(),
    );

    const pivotUnassignedDrill = await readPivotDrill([FILTER_NONE]);
    expect(pivotUnassignedDrill.count).toBe(1);
    expect(pivotUnassignedDrill.data.map((row) => row.id)).toEqual([
      s6.shortcode,
    ]);

    // List input parsing checks the entity discriminator. The filter manifest
    // resolves invalid references, and the read owner must return no rows.
    const invalidVendorFilters = buildFiltersFromManifest(
      generatedEntityFilterCodecs.shipment,
      filterGetterFromColumnFilters([
        { id: "vendorId", value: [SHIPMENT_MULTIPLE_MERCHANTS_KEY] },
      ]),
    );
    expect(invalidVendorFilters).toEqual({
      vendorId: [UNRESOLVABLE_ENTITY_FILTER],
    });
    const invalidVendor = await shipmentScaffold.read(ctx.db, {
      filters: parseEntityListInput("shipment", {
        entity: "shipment",
        filters: invalidVendorFilters,
      }).filters,
      pagination: { pageIndex: 0, pageSize: 50 },
      sorts: [],
      readIntent: "page",
    });
    expect(invalidVendor.count).toBe(0);
    expect(invalidVendor.data).toEqual([]);

    // 5. Timing rows drill-through reuses the same live-vendor union, including
    //    single item-only merchant label/ID/logo, capture-inferred + item multi-merchant,
    //    and soft-deleted vendor/expense exclusion.
    const timingRows = await executePlotShipmentRows(context, {
      basis: "order",
      dateFrom,
      dateTo,
      inclusion: "all",
      sortBy: "date",
      sortDir: "asc",
      page: 1,
      pageSize: 50,
    });
    expect(timingRows.totalCohort).toBe(6);
    const timingById = new Map(timingRows.rows.map((r) => [r.shipmentId, r]));

    expect(timingById.get(s1.shortcode)).toMatchObject({
      merchantId: vendorAlpha.shortcode,
      merchantName: "Synthetic Merchant Alpha",
      merchantLogoUrl: null,
      merchantCount: 1,
    });
    expect(timingById.get(s3.shortcode)).toMatchObject({
      merchantId: null,
      merchantName: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
      merchantLogoUrl: null,
      merchantCount: 2,
    });
    expect(timingById.get(s5.shortcode)).toMatchObject({
      merchantId: vendorBeta.shortcode,
      merchantName: "Synthetic Merchant Beta",
      merchantLogoUrl: getR2PublicUrl(betaLogoKey),
      merchantCount: 1,
    });
    expect(timingById.get(s6.shortcode)).toMatchObject({
      merchantId: null,
      merchantName: null,
      merchantLogoUrl: null,
      merchantCount: 0,
    });
    expect(timingById.get(s7.shortcode)).toMatchObject({
      merchantId: vendorGamma.shortcode,
      merchantName: "Synthetic Merchant Gamma",
      merchantLogoUrl: null,
      merchantCount: 1,
    });
    expect(timingById.get(s8.shortcode)).toMatchObject({
      merchantId: null,
      merchantName: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
      merchantLogoUrl: null,
      merchantCount: 2,
    });
  });
});
