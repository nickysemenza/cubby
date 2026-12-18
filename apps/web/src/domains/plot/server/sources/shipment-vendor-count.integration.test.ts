import { buildFiltersFromManifest } from "@cubby/schemas/entity-definitions/list-filters";
import {
  FILTER_ANY,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
} from "@cubby/schemas/filter-sentinel-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { PlotDrillTarget } from "@cubby/schemas/plot";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
} from "~/domains/shipment/server/repo/shipment-vendor";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { parseEntityListInput } from "~/entity/model/list-contracts";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { expense, shipmentItem } from "~/server/db/schema";
import { refreshDerivedForWrite } from "~/server/generic/derived/service/refresh";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { drillListFilters } from "../../ui/plot-format";
import { executePlotQuery } from "../engine";
import { OTHER_BUCKET } from "../fold";

describe("shipment.count vendor multiple-merchants grouping and drill", () => {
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

  it("groups multi-merchant shipments distinctly across direct and item purchase evidence with additive counts and exact list drills", async () => {
    const carrier = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Carrier One",
    });
    const vendorAlpha = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merchant Alpha",
    });
    const vendorBeta = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merchant Beta",
    });
    const vendorGamma = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merchant Gamma",
    });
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
    // S7: direct purchase Gamma + soft-deleted item expense Alpha -> Gamma
    const s7 = await recordShipment(
      "SYNTH-MV-07",
      "2026-04-11",
      "delivered",
      purchaseGamma.shortcode,
    );
    await getDb(ctx.db).insert(shipmentItem).values({
      shipmentId: s7.id,
      productId: itemProduct.id,
      expenseId: deletedExpenseAlpha.id,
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

    const allShipments = [s1, s2, s3, s4, s5, s6, s7, sPrior];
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

    // 1. Additive vendor breakdown with compare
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
    expect(rollup?.count).toBe(7);
    expect(rollup?.compareTotal).toBe(1);

    const leafSeries = byVendor.series.filter((s) => s.role !== "rollup");
    // Each shipment is counted exactly once across all groups.
    expect(leafSeries.reduce((sum, s) => sum + (s.count ?? 0), 0)).toBe(7);

    const multiSeries = byVendor.series.find(
      (s) => s.breakdownKey === SHIPMENT_MULTIPLE_MERCHANTS_KEY,
    );
    expect(multiSeries).toMatchObject({
      role: "named",
      label: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
      count: 2,
      total: 2,
      values: [2],
      compareTotal: 1,
      compareValues: [1],
      additive: true,
    });
    expect(multiSeries?.drill?.filters).toEqual([
      {
        id: "vendorId",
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
    ]);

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

    expect(alphaSeries?.count).toBe(2);
    expect(betaSeries?.count).toBe(1);
    expect(gammaSeries?.count).toBe(1);
    expect(unresolvedSeries).toMatchObject({
      role: "unresolved",
      count: 1,
      total: 1,
      values: [1],
    });

    // Verify exact list drill for every group through the real filter codec + schema + scaffold.
    const multiDrill = await readDrillShipmentIds(multiSeries?.drill, range);
    expect(multiDrill.count).toBe(2);
    expect(multiDrill.data.map((row) => row.id).sort()).toEqual(
      [s3.shortcode, s4.shortcode].sort(),
    );
    for (const row of multiDrill.data) {
      expect(row.vendorId).toBeNull();
      expect(row.vendorName).toBe(SHIPMENT_MULTIPLE_MERCHANTS_LABEL);
    }

    const alphaDrill = await readDrillShipmentIds(alphaSeries?.drill, range);
    expect(alphaDrill.data.map((row) => row.id).sort()).toEqual(
      [s1.shortcode, s2.shortcode].sort(),
    );

    const betaDrill = await readDrillShipmentIds(betaSeries?.drill, range);
    expect(betaDrill.data.map((row) => row.id)).toEqual([s5.shortcode]);

    const gammaDrill = await readDrillShipmentIds(gammaSeries?.drill, range);
    expect(gammaDrill.data.map((row) => row.id)).toEqual([s7.shortcode]);

    const unresolvedDrill = await readDrillShipmentIds(
      unresolvedSeries?.drill,
      range,
    );
    expect(unresolvedDrill.count).toBe(1);
    expect(unresolvedDrill.data.map((row) => row.id)).toEqual([s6.shortcode]);

    // 2. When topN folds Multiple merchants into Other, Other's drill stays exact
    //    and keeps unresolved separate.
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
    const otherSeries = topOne.series.find((s) => s.role === "other");
    expect(otherSeries?.breakdownKey).toBe(OTHER_BUCKET);
    expect(otherSeries?.count).toBe(4);
    const otherDrill = await readDrillShipmentIds(otherSeries?.drill, range);
    expect(otherDrill.count).toBe(4);
    // Kept top-1 is either Alpha (2) or Multiple merchants (2) depending on key sort tiebreak.
    const keptTop = topOne.series.find((s) => s.role === "named");
    const keptDrill = await readDrillShipmentIds(keptTop?.drill, range);
    expect(keptDrill.count).toBe(2);
    const unionTopOneIds = [
      ...keptDrill.data.map((r) => r.id),
      ...otherDrill.data.map((r) => r.id),
      ...unresolvedDrill.data.map((r) => r.id),
    ].sort();
    expect(unionTopOneIds).toEqual(
      [
        s1.shortcode,
        s2.shortcode,
        s3.shortcode,
        s4.shortcode,
        s5.shortcode,
        s6.shortcode,
        s7.shortcode,
      ].sort(),
    );

    // 3. Multi-dimensional pivot: vendor -> shipmentStatus keeps Multiple merchants
    //    additive and drills accurately to delivered multi-merchant shipments only.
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
    expect(multiDelivered?.count).toBe(1);
    const multiDeliveredDrill = await readDrillShipmentIds(
      multiDelivered?.drill,
      range,
    );
    expect(multiDeliveredDrill.count).toBe(1);
    expect(multiDeliveredDrill.data.map((row) => row.id)).toEqual([
      s3.shortcode,
    ]);
  });
});
