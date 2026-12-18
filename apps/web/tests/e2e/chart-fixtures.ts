import { expect, type Page, type TestInfo } from "@playwright/test";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainDerivedRefreshFrontier } from "~/server/testing/derived-refresh";

import {
  createEvidenceHarnessContext,
  createFixtureGraph,
  getFixtureDb,
} from "./fixtures/core";
import { uniqueName } from "./support/e2e-helpers";

/**
 * Isolated historical window unused by other E2E specs so chart counts,
 * percentiles, and drill rows stay deterministic across shared worker DBs.
 */
export const CHART_WINDOW_FROM = "2024-01-01";
export const CHART_WINDOW_TO = "2024-03-31";

export type ChartTheme = "light" | "dark";

export interface SeededChartDataset {
  dateFrom: string;
  dateTo: string;
  categories: {
    groceries: { id: string; name: string };
    tools: { id: string; name: string };
  };
  vendors: {
    merchantAlpha: { id: string; name: string };
    merchantBeta: { id: string; name: string };
    carrierAlpha: { id: string; shortcode: string; name: string };
    carrierBeta: { id: string; shortcode: string; name: string };
  };
  expenses: {
    janGroceries: { id: string; name: string };
    febGroceries: { id: string; name: string };
    marTools: { id: string; name: string };
  };
  shipments: {
    eligibleFastShortcode: string;
    eligibleSlowShortcode: string;
    excludedMissingPurchaseShortcode: string;
  };
}

/**
 * Seeds a self-contained synthetic spending + shipment timing cohort inside
 * `2024-01-01..2024-03-31`:
 * - Two root spending categories and three dated expenses across Jan/Feb/Mar
 *   for Explore starters, category breakdowns, and expense source drills.
 * - Two synthetic carriers and three incoming delivered shipments:
 *   1. Carrier Alpha: linked purchase (4 days order-to-delivery), dispatch
 *      notice (2 days notice-to-delivery), and exact UTC carrier acceptance +
 *      delivery instants (36 hours verified transit).
 *   2. Carrier Beta: linked purchase (6 days order-to-delivery) and dispatch
 *      notice (3 days notice-to-delivery), date-only delivery (excluded from
 *      verified carrier hours).
 *   3. Carrier Alpha: unlinked package delivered on 2024-03-14 (excluded from
 *      order-to-delivery with `missing_purchase_link`, included in delivery
 *      cohort denominator).
 */
export async function seedChartJourneyDataset(
  page: Page,
  testInfo: TestInfo,
): Promise<SeededChartDataset> {
  const groceriesName = uniqueName(testInfo, "Synth Chart Pantry");
  const toolsName = uniqueName(testInfo, "Synth Chart Hardware");
  const merchantAlphaName = uniqueName(testInfo, "Synth Merchant North");
  const merchantBetaName = uniqueName(testInfo, "Synth Merchant Harbor");
  const carrierAlphaName = uniqueName(testInfo, "Synth Carrier Atlas");
  const carrierBetaName = uniqueName(testInfo, "Synth Carrier Beacon");
  const janExpenseName = uniqueName(testInfo, "Synth Jan Pantry Order");
  const febExpenseName = uniqueName(testInfo, "Synth Feb Pantry Restock");
  const marExpenseName = uniqueName(testInfo, "Synth Mar Hardware Kit");

  const graph = await createFixtureGraph(page, async (create) => {
    const groceries = await create("spendingCategory", { name: groceriesName });
    const tools = await create("spendingCategory", { name: toolsName });

    const merchantAlpha = await create("vendor", { name: merchantAlphaName });
    const merchantBeta = await create("vendor", { name: merchantBetaName });

    const purchaseJan = await create("purchase", {
      vendorId: merchantAlpha.id,
      date: "2024-01-10",
    });
    const purchaseFeb = await create("purchase", {
      vendorId: merchantBeta.id,
      date: "2024-02-08",
    });

    const janGroceries = await create("expense", {
      name: janExpenseName,
      cost: 84,
      date: "2024-01-12",
      costType: "materials",
      trade: "other",
      purchaseId: purchaseJan.id,
      spendingCategoryId: groceries.id,
    });
    const febGroceries = await create("expense", {
      name: febExpenseName,
      cost: 116,
      date: "2024-02-14",
      costType: "materials",
      trade: "other",
      purchaseId: purchaseFeb.id,
      spendingCategoryId: groceries.id,
    });
    const marTools = await create("expense", {
      name: marExpenseName,
      cost: 65,
      date: "2024-03-11",
      costType: "materials",
      trade: "other",
      spendingCategoryId: tools.id,
    });

    return {
      groceries,
      tools,
      merchantAlpha,
      merchantBeta,
      purchaseJan,
      purchaseFeb,
      janGroceries,
      febGroceries,
      marTools,
    };
  });

  const db = getFixtureDb();

  const carrierAlpha = await insertWithShortcode(db, "vendor", {
    name: carrierAlphaName,
  });
  const carrierBeta = await insertWithShortcode(db, "vendor", {
    name: carrierBetaName,
  });

  const orderAlpha = await insertFieldsFixture(db, "purchase", {
    vendorId: graph.merchantAlpha.id as never,
    orderId: uniqueName(testInfo, "SYN-ORD-A"),
    date: "2024-01-10",
    statedTotal: 8400n,
  });
  const orderBeta = await insertFieldsFixture(db, "purchase", {
    vendorId: graph.merchantBeta.id as never,
    orderId: uniqueName(testInfo, "SYN-ORD-B"),
    date: "2024-02-08",
    statedTotal: 11600n,
  });

  const { actor } = await createEvidenceHarnessContext(page);
  const trackFast = uniqueName(testInfo, "SYN-TRK-FAST");
  const trackSlow = uniqueName(testInfo, "SYN-TRK-SLOW");
  const trackUnlinked = uniqueName(testInfo, "SYN-TRK-UNLINKED");

  const fastRecorded = await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/synth-fast",
        externalKey: `${trackFast}-capture`,
        capturedAt: "2024-01-15T12:00:00Z",
        content: `Synthetic carrier tracking capture ${trackFast}`,
      },
      purchaseId: orderAlpha.shortcode,
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: trackFast,
          distinctPackageEvidence: null,
          carrierId: carrierAlpha.shortcode,
          carrierName: carrierAlphaName,
          trackingNumber: trackFast,
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: `${trackFast}-notice`,
              kind: "vendor_shipped",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2024-01-12" },
              rawStatus: "Synthetic dispatch notice",
              location: null,
              carrierId: carrierAlpha.shortcode,
              carrierName: carrierAlphaName,
              trackingNumber: trackFast,
            },
            {
              sourceEventKey: `${trackFast}-pickup`,
              kind: "carrier_possession",
              timeBasis: "stated_event",
              time: { kind: "instant", value: "2024-01-13T08:00:00Z" },
              rawStatus: "Synthetic carrier acceptance",
              location: "Origin hub",
              carrierId: carrierAlpha.shortcode,
              carrierName: carrierAlphaName,
              trackingNumber: trackFast,
            },
            {
              sourceEventKey: `${trackFast}-delivered`,
              kind: "delivered",
              timeBasis: "stated_event",
              time: { kind: "instant", value: "2024-01-14T20:00:00Z" },
              rawStatus: "Synthetic delivered",
              location: "Front porch",
              carrierId: carrierAlpha.shortcode,
              carrierName: carrierAlphaName,
              trackingNumber: trackFast,
            },
          ],
        },
      ],
    },
    actor,
  );

  const slowRecorded = await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/synth-slow",
        externalKey: `${trackSlow}-capture`,
        capturedAt: "2024-02-15T12:00:00Z",
        content: `Synthetic carrier tracking capture ${trackSlow}`,
      },
      purchaseId: orderBeta.shortcode,
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: trackSlow,
          distinctPackageEvidence: null,
          carrierId: carrierBeta.shortcode,
          carrierName: carrierBetaName,
          trackingNumber: trackSlow,
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: `${trackSlow}-notice`,
              kind: "vendor_shipped",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2024-02-11" },
              rawStatus: "Synthetic dispatch notice",
              location: null,
              carrierId: carrierBeta.shortcode,
              carrierName: carrierBetaName,
              trackingNumber: trackSlow,
            },
            {
              sourceEventKey: `${trackSlow}-delivered`,
              kind: "delivered",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2024-02-14" },
              rawStatus: "Synthetic delivered",
              location: null,
              carrierId: carrierBeta.shortcode,
              carrierName: carrierBetaName,
              trackingNumber: trackSlow,
            },
          ],
        },
      ],
    },
    actor,
  );

  const unlinkedRecorded = await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/synth-unlinked",
        externalKey: `${trackUnlinked}-capture`,
        capturedAt: "2024-03-15T12:00:00Z",
        content: `Synthetic carrier tracking capture ${trackUnlinked}`,
      },
      purchaseId: null,
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: trackUnlinked,
          distinctPackageEvidence: null,
          carrierId: carrierAlpha.shortcode,
          carrierName: carrierAlphaName,
          trackingNumber: trackUnlinked,
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: `${trackUnlinked}-delivered`,
              kind: "delivered",
              timeBasis: "stated_event",
              time: { kind: "date", value: "2024-03-14" },
              rawStatus: "Synthetic delivered without purchase link",
              location: null,
              carrierId: carrierAlpha.shortcode,
              carrierName: carrierAlphaName,
              trackingNumber: trackUnlinked,
            },
          ],
        },
      ],
    },
    actor,
  );

  await drainDerivedRefreshFrontier(db);

  const eligibleFastShortcode = fastRecorded.shipmentIds[0];
  const eligibleSlowShortcode = slowRecorded.shipmentIds[0];
  const excludedMissingPurchaseShortcode = unlinkedRecorded.shipmentIds[0];
  if (
    !eligibleFastShortcode ||
    !eligibleSlowShortcode ||
    !excludedMissingPurchaseShortcode
  ) {
    throw new Error("Failed to seed synthetic chart shipments");
  }

  return {
    dateFrom: CHART_WINDOW_FROM,
    dateTo: CHART_WINDOW_TO,
    categories: {
      groceries: {
        id: graph.groceries.id,
        name: groceriesName,
      },
      tools: {
        id: graph.tools.id,
        name: toolsName,
      },
    },
    vendors: {
      merchantAlpha: {
        id: graph.merchantAlpha.id,
        name: merchantAlphaName,
      },
      merchantBeta: {
        id: graph.merchantBeta.id,
        name: merchantBetaName,
      },
      carrierAlpha: {
        id: carrierAlpha.id,
        shortcode: carrierAlpha.shortcode,
        name: carrierAlphaName,
      },
      carrierBeta: {
        id: carrierBeta.id,
        shortcode: carrierBeta.shortcode,
        name: carrierBetaName,
      },
    },
    expenses: {
      janGroceries: { id: graph.janGroceries.id, name: janExpenseName },
      febGroceries: { id: graph.febGroceries.id, name: febExpenseName },
      marTools: { id: graph.marTools.id, name: marExpenseName },
    },
    shipments: {
      eligibleFastShortcode,
      eligibleSlowShortcode,
      excludedMissingPurchaseShortcode,
    },
  };
}

/**
 * Sets Cubby's persisted appearance choice (`cubby.appearance`) before
 * navigation so `<head>`'s `appearanceScript` applies `data-theme` pre-paint.
 */
export async function applyChartTheme(page: Page, theme: ChartTheme) {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
  await page.addInitScript((scheme) => {
    window.localStorage.setItem("cubby.appearance", JSON.stringify(scheme));
    document.documentElement.dataset.theme = scheme;
  }, theme);
}

/**
 * Verifies the resolved Orchard theme on `<html>` and ensures the document has
 * no unintended horizontal page overflow (1px subpixel tolerance).
 */
export async function expectThemeAndNoHorizontalOverflow(
  page: Page,
  theme: ChartTheme,
) {
  await expect
    .poll(() =>
      page.evaluate(() => ({
        theme: document.documentElement.dataset.theme ?? null,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      })),
    )
    .toEqual({
      theme,
      scrollWidth: expect.any(Number),
      clientWidth: expect.any(Number),
    });

  const metrics = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme ?? null,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(metrics.theme).toBe(theme);
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected (${metrics.scrollWidth}px > ${metrics.clientWidth}px) in ${theme} theme`,
  ).toBeLessThanOrEqual(metrics.clientWidth + 1);
}
