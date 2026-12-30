import {
  OTHER_CARRIER_KEY,
  PLOT_METRICS,
  PLOT_PRESETS,
  UNKNOWN_CARRIER_KEY,
  type PlotQueryInput,
  type PlotQueryOutput,
  type PlotShipmentRowsInput,
  type PlotShipmentRowsOutput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { defaultParseSearch } from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { exploreSearchSchema } from "~/domains/plot/ui/explore-search";
import { ExploreWorkbench } from "~/domains/plot/ui/explore-workbench";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ShipmentExploreEvidence } from "./shipment-explore-evidence";
import {
  buildShipmentRowsQueryInput,
  encodeShippingRowsInput,
  parseShippingRowsParam,
} from "./shipment-timing-model";
import { ShipmentsInsights } from "./shipments-insights";
import {
  buildShipmentsInsightsUrl,
  parseShipmentsInsightsSearch,
  type ShipmentsInsightsSearch,
} from "./shipments-insights-search";

function buildSyntheticRowsOutput(
  input: PlotShipmentRowsInput,
): PlotShipmentRowsOutput {
  const shipmentId = testShortcode("shipment", "SHP-101");
  const merchantId = testShortcode("vendor", "VND-MRC1");
  const isUnknown = input.carrier === UNKNOWN_CARRIER_KEY;
  const carrierId = isUnknown
    ? null
    : input.carrier === OTHER_CARRIER_KEY || !input.carrier
      ? testShortcode("vendor", "VND-OTH1")
      : input.carrier;
  const carrierName = isUnknown
    ? "Unknown carrier"
    : input.carrier === OTHER_CARRIER_KEY
      ? "Regional Parcel"
      : "Carrier Alpha";

  return {
    basis: input.basis,
    unit: input.basis === "carrier" ? "hours" : "days",
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    totalCohort: 3,
    eligibleCount: 2,
    excludedCount: 1,
    legacyTimeBasisCount: 0,
    p50: 4,
    p90: 7,
    exclusions: [{ reason: "label_only", count: 1 }],
    filteredTotal: 1,
    page: input.page,
    pageSize: input.pageSize,
    rows: [
      {
        shipmentId,
        shipmentName: "Synthetic Parcel 1",
        cohortDate: input.dateFrom,
        orderDate: input.dateFrom,
        purchaseId: null,
        dispatchDate: input.dateFrom,
        dispatchSourceKind: "vendor_shipped",
        dispatchTimeBasis: "stated_event",
        carrierScanAt: null,
        carrierScanDate: null,
        deliveredAt: null,
        deliveredDate: input.dateTo,
        status: "delivered",
        carrierId,
        carrierName,
        carrierLogoUrl: null,
        merchantId,
        merchantName: "Merchant One",
        merchantLogoUrl: null,
        merchantCount: 1,
        eligible: input.inclusion !== "excluded",
        elapsed: input.inclusion === "excluded" ? null : 4,
        exclusionReason: input.inclusion === "excluded" ? "label_only" : null,
        legacyTimeBasis: false,
      },
    ],
  };
}

function StatefulHarness({ initialEncoded }: { initialEncoded: string }) {
  const [encoded, setEncoded] = useState<string | undefined>(initialEncoded);
  if (!encoded) {
    return <div data-testid="dismissed">Dismissed</div>;
  }
  return (
    <div>
      <ShipmentExploreEvidence encoded={encoded} onChange={setEncoded} />
      <output data-testid="encoded-state">{encoded}</output>
    </div>
  );
}

describe("ShipmentExploreEvidence", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  afterEach(() => {
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
  });

  function setupHarness() {
    const requests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        requests.push(typed);
        return {
          ok: true,
          data: buildSyntheticRowsOutput(typed),
        };
      }
      throw new Error(`Unexpected operation in test: ${operationId}`);
    });
    return { ...harness, requests };
  }

  it("queries exact Unknown carrier row scope, labels independent delivery window, links to Shipment insights, and dismisses", async () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const initialInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: UNKNOWN_CARRIER_KEY,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });
    const encoded = encodeShippingRowsInput(initialInput)!;

    render(
      <Wrapper>
        <StatefulHarness initialEncoded={encoded} />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Synthetic Parcel 1")).toBeTruthy();
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual(initialInput);
    expect(
      screen.getAllByText(/Original delivery window · independent of charts/i)
        .length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/Carrier: Unknown carrier/i).length,
    ).toBeGreaterThan(0);

    const reportLink = screen.getByRole("link", {
      name: /Open Shipment insights/i,
    });
    const href = reportLink.getAttribute("href");
    expect(href).toContain("/shipments/insights?");
    const params = new URL(href!, "https://example.test").searchParams;
    expect(params.get("from")).toBe("2026-03-01");
    expect(params.get("to")).toBe("2026-03-31");
    expect(params.get("carrier")).toBe(UNKNOWN_CARRIER_KEY);

    fireEvent.click(
      screen.getByRole("button", { name: /Dismiss shipping evidence/i }),
    );
    expect(screen.getByTestId("dismissed")).toBeTruthy();
  });

  it("preserves excludeCarriers for Other across sorting updates via onChange", async () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const topCarrierA = testShortcode("vendor", "VND-TOP1");
    const topCarrierB = testShortcode("vendor", "VND-TOP2");
    const otherInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "notice",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: [topCarrierA, topCarrierB],
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });

    render(
      <Wrapper>
        <StatefulHarness
          initialEncoded={encodeShippingRowsInput(otherInput)!}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Synthetic Parcel 1")).toBeTruthy();
    });
    expect(requests[0]?.carrier).toBe(OTHER_CARRIER_KEY);
    expect(requests[0]?.excludeCarriers).toEqual([topCarrierA, topCarrierB]);
    expect(
      screen.getByText(/Carrier: Other carriers \(excluding 2 top named\)/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Elapsed/i }));

    await waitFor(() => {
      const updated = parseShippingRowsParam(
        screen.getByTestId("encoded-state").textContent ?? "",
      );
      expect(updated?.sortBy).toBe("elapsed");
      expect(updated?.carrier).toBe(OTHER_CARRIER_KEY);
      expect(updated?.excludeCarriers).toEqual([topCarrierA, topCarrierB]);
    });
  });

  it("fails closed without issuing a query when encoded shippingRows is invalid", () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const onChange = vi.fn();

    render(
      <Wrapper>
        <ShipmentExploreEvidence encoded='{"bad":true}' onChange={onChange} />
      </Wrapper>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Invalid shipping evidence scope/i)).toBeTruthy();
    expect(requests).toHaveLength(0);

    fireEvent.click(
      screen.getByRole("button", { name: /Dismiss shipping evidence/i }),
    );
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it("fails closed without issuing a query when encoded shippingRows has Other without excludeCarriers", () => {
    const { wrapper: Wrapper, requests } = setupHarness();
    const onChange = vi.fn();

    render(
      <Wrapper>
        <ShipmentExploreEvidence
          encoded={JSON.stringify({
            dateFrom: "2026-03-01",
            dateTo: "2026-03-31",
            basis: "order",
            carrier: OTHER_CARRIER_KEY,
          })}
          onChange={onChange}
        />
      </Wrapper>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Invalid shipping evidence scope/i)).toBeTruthy();
    expect(requests).toHaveLength(0);
  });
});

function buildSyntheticPlotOutput(
  input: PlotQueryInput,
  namedCarriers: readonly { key: string; label: string }[],
  options?: {
    includeOther?: boolean;
    buckets?: PlotQueryOutput["buckets"];
  },
): PlotQueryOutput {
  const buckets = options?.buckets ?? [
    {
      key: "2026-03",
      label: "Mar 2026",
      start: input.dateFrom,
      end: input.dateTo,
      isPartial: false,
    },
  ];
  const bucketCount = buckets.length;
  const series = input.series.flatMap<PlotQueryOutput["series"][number]>(
    (req, idx) => {
      const requestId = req.seriesKey ?? `s${idx}`;
      const isTiming =
        req.metric.includes("_days") || req.metric.includes("_hours");
      const unit = req.metric.includes("_hours")
        ? ("hours" as const)
        : isTiming
          ? ("days" as const)
          : ("count" as const);
      const baseSeries = {
        requestId,
        metric: req.metric,
        unit,
        missingPolicy: isTiming ? ("gap" as const) : ("zero" as const),
        aggregation: isTiming ? ("p50" as const) : ("count" as const),
        role: "named" as const,
        additive: !isTiming,
        countNoun: ["shipment", "shipments"] as [string, string],
        semanticTone: null,
        emoji: null,
        compareValues: null,
        compareTotal: null,
        drill: null,
      };
      if (req.groupBy === "carrier") {
        const namedSeries: PlotQueryOutput["series"][number][] =
          namedCarriers.map((carrier, rank) => ({
            ...baseSeries,
            id: `${requestId}:${carrier.key}`,
            label: carrier.label,
            rank,
            breakdownKey: carrier.key,
            breakdownLabel: carrier.label,
            values: Array.from({ length: bucketCount }, () =>
              isTiming ? 4 : 3,
            ),
            total: isTiming ? 4 : 3 * bucketCount,
            count: 3 * bucketCount,
            meta: isTiming
              ? {
                  sampleCounts: Array.from({ length: bucketCount }, () => 3),
                  eligibleCounts: Array.from({ length: bucketCount }, () => 3),
                  exclusions: [],
                }
              : undefined,
          }));
        if (options?.includeOther) {
          namedSeries.push({
            ...baseSeries,
            role: "other" as const,
            id: `${requestId}:${OTHER_CARRIER_KEY}`,
            label: "Other (1)",
            rank: namedCarriers.length,
            breakdownKey: OTHER_CARRIER_KEY,
            breakdownLabel: "Other (1)",
            values: Array.from({ length: bucketCount }, () =>
              isTiming ? 6 : 2,
            ),
            total: isTiming ? 6 : 2 * bucketCount,
            count: 2 * bucketCount,
            meta: isTiming
              ? {
                  sampleCounts: Array.from({ length: bucketCount }, () => 2),
                  eligibleCounts: Array.from({ length: bucketCount }, () => 2),
                  exclusions: [],
                }
              : undefined,
          });
        }
        return namedSeries;
      }
      return [
        {
          ...baseSeries,
          id: requestId,
          label: req.metric,
          rank: 0,
          breakdownKey: null,
          breakdownLabel: null,
          values: Array.from({ length: bucketCount }, () =>
            namedCarriers.length > 0 ? 4 : null,
          ),
          total: namedCarriers.length > 0 ? 4 : null,
          count: namedCarriers.length > 0 ? 3 * bucketCount : 0,
          meta: isTiming
            ? {
                sampleCounts: Array.from({ length: bucketCount }, () =>
                  namedCarriers.length > 0 ? 3 : 0,
                ),
                eligibleCounts: Array.from({ length: bucketCount }, () =>
                  namedCarriers.length > 0 ? 3 : 0,
                ),
                exclusions: [],
              }
            : undefined,
        },
      ];
    },
  );
  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    granularity: input.granularity,
    compare: input.compare,
    compareRange: null,
    buckets,
    warnings: [],
    series,
  };
}

describe("ShipmentsInsights Other complement proof", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  afterEach(() => {
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
  });

  it("defers plot.shipmentRows and Explore handoff for a saved Other URL until ranking proves exclusions", async () => {
    const carrierA = testShortcode("vendor", "VND-TOP1");
    const carrierB = testShortcode("vendor", "VND-TOP2");
    const rowRequests: PlotShipmentRowsInput[] = [];
    const pendingPlotResolvers: Array<() => void> = [];

    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        const typed = input as PlotQueryInput;
        await new Promise<void>((resolve) => {
          pendingPlotResolvers.push(resolve);
        });
        return {
          ok: true,
          data: buildSyntheticPlotOutput(typed, [
            { key: carrierA, label: "Carrier One" },
            { key: carrierB, label: "Carrier Two" },
          ]),
        };
      }
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        rowRequests.push(typed);
        return { ok: true, data: buildSyntheticRowsOutput(typed) };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    const Wrapper = harness.wrapper;
    render(
      <Wrapper>
        <ShipmentsInsights
          search={{
            from: "2026-03-01",
            to: "2026-03-31",
            carrier: OTHER_CARRIER_KEY,
          }}
          onSearchChange={() => {}}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(pendingPlotResolvers.length).toBeGreaterThanOrEqual(2);
    });
    // Before ranking settles: no unproven plot.shipmentRows call, no Explore link offered.
    expect(rowRequests).toHaveLength(0);
    expect(screen.queryByRole("link", { name: /Open in Explore/i })).toBeNull();

    // Resolve ranking queries -> complement is now proven.
    for (const resolve of pendingPlotResolvers.splice(0)) {
      resolve();
    }

    await waitFor(() => {
      expect(rowRequests).toHaveLength(1);
    });
    expect(rowRequests[0]?.carrier).toBe(OTHER_CARRIER_KEY);
    expect(rowRequests[0]?.excludeCarriers).toEqual([carrierA, carrierB]);

    const exploreLink = await screen.findByRole("link", {
      name: /Open in Explore/i,
    });
    const href = exploreLink.getAttribute("href") ?? "";
    const shippingRowsParam = new URL(
      href,
      "https://example.test",
    ).searchParams.get("shippingRows");
    expect(shippingRowsParam).toBeTruthy();
    const routerUnwrapped =
      typeof JSON.parse(shippingRowsParam!) === "string"
        ? (JSON.parse(shippingRowsParam!) as string)
        : shippingRowsParam!;
    const decoded = parseShippingRowsParam(routerUnwrapped);
    expect(decoded?.carrier).toBe(OTHER_CARRIER_KEY);
    expect(decoded?.excludeCarriers).toEqual([carrierA, carrierB]);
  });

  it("renders a clean empty state without querying plot.shipmentRows for a saved Other URL in an empty window", async () => {
    const rowRequests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        return {
          ok: true,
          data: buildSyntheticPlotOutput(input as PlotQueryInput, []),
        };
      }
      if (operationId === "plot.shipmentRows") {
        rowRequests.push(input as PlotShipmentRowsInput);
        return {
          ok: true,
          data: buildSyntheticRowsOutput(input as PlotShipmentRowsInput),
        };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    const Wrapper = harness.wrapper;
    render(
      <Wrapper>
        <ShipmentsInsights
          search={{
            from: "2026-03-01",
            to: "2026-03-31",
            carrier: OTHER_CARRIER_KEY,
          }}
          onSearchChange={() => {}}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          /No contributing shipments match the current selection/i,
        ),
      ).toBeTruthy();
    });
    expect(rowRequests).toHaveLength(0);

    const exploreLink = screen.getByRole("link", {
      name: /Open in Explore/i,
    });
    const href = exploreLink.getAttribute("href") ?? "";
    expect(
      new URL(href, "https://example.test").searchParams.get("shippingRows"),
    ).toBeNull();
  });

  it("fails closed without querying plot.shipmentRows or offering Explore when ranking fails on a saved Other URL", async () => {
    const rowRequests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        return {
          ok: false,
          error: {
            code: "INTERNAL",
            message: "Ranking unavailable",
            status: 500,
            retryable: false,
          },
        };
      }
      if (operationId === "plot.shipmentRows") {
        rowRequests.push(input as PlotShipmentRowsInput);
        return {
          ok: true,
          data: buildSyntheticRowsOutput(input as PlotShipmentRowsInput),
        };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    const Wrapper = harness.wrapper;
    render(
      <Wrapper>
        <ShipmentsInsights
          search={{
            from: "2026-03-01",
            to: "2026-03-31",
            carrier: OTHER_CARRIER_KEY,
          }}
          onSearchChange={() => {}}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(
        screen.getAllByText(/Ranking unavailable/i).length,
      ).toBeGreaterThan(0);
    });
    expect(rowRequests).toHaveLength(0);
    expect(screen.queryByRole("link", { name: /Open in Explore/i })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Open volume report" }),
    ).toBeNull();
  });

  it("preserves exact top-7-of-8 Other membership across Explore return and reload without excluding the 8th carrier", async () => {
    const eightCarriers = Array.from({ length: 8 }, (_, idx) => ({
      key: testShortcode("vendor", `VND-C${idx + 1}`),
      label: `Carrier ${idx + 1}`,
    }));
    const top7Keys = eightCarriers.slice(0, 7).map((c) => c.key);
    const eighthCarrier = eightCarriers[7]!;

    const exploreRowsInput = buildShipmentRowsQueryInput({
      dateFrom: "2026-03-01",
      dateTo: "2026-03-31",
      basis: "order",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: top7Keys,
      inclusion: "all",
      exclusionReason: null,
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: 20,
    });

    const rowRequests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        // Exact-pivot queries return all 8 named carriers with no Other row.
        return {
          ok: true,
          data: buildSyntheticPlotOutput(
            input as PlotQueryInput,
            eightCarriers,
          ),
        };
      }
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        rowRequests.push(typed);
        const excluded = new Set(typed.excludeCarriers ?? []);
        const eighthExcluded = excluded.has(eighthCarrier.key);
        const base = buildSyntheticRowsOutput(typed);
        if (eighthExcluded) {
          return {
            ok: true,
            data: {
              ...base,
              totalCohort: 0,
              eligibleCount: 0,
              excludedCount: 0,
              filteredTotal: 0,
              rows: [],
            },
          };
        }
        return {
          ok: true,
          data: {
            ...base,
            rows: base.rows.map((r) => ({
              ...r,
              shipmentName: "Synthetic Parcel 8",
              carrierId: eighthCarrier.key,
              carrierName: eighthCarrier.label,
            })),
          },
        };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    const Wrapper = harness.wrapper;
    const exploreView = render(
      <Wrapper>
        <ShipmentExploreEvidence
          encoded={encodeShippingRowsInput(exploreRowsInput)!}
          onChange={() => {}}
        />
      </Wrapper>,
    );

    const returnLink = await screen.findByRole("link", {
      name: /Open Shipment insights/i,
    });
    const returnHref = returnLink.getAttribute("href") ?? "";
    expect(returnHref).toContain("/shipments/insights?");
    const reloadedSearch = parseShipmentsInsightsSearch(
      Object.fromEntries(
        new URL(returnHref, "https://example.test").searchParams,
      ),
    );
    expect(reloadedSearch).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      carrier: OTHER_CARRIER_KEY,
      excludeCarriers: top7Keys,
    });
    exploreView.unmount();

    // Simulate reload / direct navigation to the returned Shipment insights URL.
    rowRequests.length = 0;
    render(
      <Wrapper>
        <ShipmentsInsights search={reloadedSearch} onSearchChange={() => {}} />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Synthetic Parcel 8")).toBeTruthy();
    });
    expect(rowRequests.length).toBeGreaterThanOrEqual(1);
    for (const req of rowRequests) {
      expect(req.carrier).toBe(OTHER_CARRIER_KEY);
      expect(req.excludeCarriers).toEqual(top7Keys);
    }
    expect(
      screen.getAllByText(/Carrier: Other carriers \(excluding 7 top named\)/i)
        .length,
    ).toBeGreaterThan(0);

    const exploreAgainLink = await screen.findByRole("link", {
      name: /Open in Explore/i,
    });
    const exploreAgainHref = exploreAgainLink.getAttribute("href") ?? "";
    const shippingRowsParam = new URL(
      exploreAgainHref,
      "https://example.test",
    ).searchParams.get("shippingRows");
    expect(shippingRowsParam).toBeTruthy();
    const unwrapped =
      typeof JSON.parse(shippingRowsParam!) === "string"
        ? (JSON.parse(shippingRowsParam!) as string)
        : shippingRowsParam!;
    const roundTripped = parseShippingRowsParam(unwrapped);
    expect(roundTripped?.carrier).toBe(OTHER_CARRIER_KEY);
    expect(roundTripped?.excludeCarriers).toEqual(top7Keys);
  });

  it("resets stale excludeCarriers when scope changes without silently broadening plot.shipmentRows", async () => {
    const eightCarriers = Array.from({ length: 8 }, (_, idx) => ({
      key: testShortcode("vendor", `VND-S${idx + 1}`),
      label: `Carrier ${idx + 1}`,
    }));
    const top7Keys = eightCarriers.slice(0, 7).map((c) => c.key);
    const newScopeCarriers = [
      { key: testShortcode("vendor", "VND-N1"), label: "New Carrier 1" },
      { key: testShortcode("vendor", "VND-N2"), label: "New Carrier 2" },
    ];

    const rowRequests: PlotShipmentRowsInput[] = [];
    const searchHistory: ShipmentsInsightsSearch[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        const typed = input as PlotQueryInput;
        const isInitialWindow =
          typed.dateFrom === "2026-03-01" && typed.dateTo === "2026-03-31";
        return {
          ok: true,
          data: buildSyntheticPlotOutput(
            typed,
            isInitialWindow ? eightCarriers : newScopeCarriers,
          ),
        };
      }
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        rowRequests.push(typed);
        return { ok: true, data: buildSyntheticRowsOutput(typed) };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    function StatefulInsights({
      initialSearch,
    }: {
      initialSearch: ShipmentsInsightsSearch;
    }) {
      const [search, setSearch] =
        useState<ShipmentsInsightsSearch>(initialSearch);
      return (
        <ShipmentsInsights
          search={search}
          onSearchChange={(next) => {
            searchHistory.push(next);
            setSearch(next);
          }}
        />
      );
    }

    const Wrapper = harness.wrapper;
    render(
      <Wrapper>
        <StatefulInsights
          initialSearch={{
            from: "2026-03-01",
            to: "2026-03-31",
            carrier: OTHER_CARRIER_KEY,
            excludeCarriers: top7Keys,
          }}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(rowRequests).toHaveLength(1);
    });
    expect(rowRequests[0]?.excludeCarriers).toEqual(top7Keys);

    // Change date window (scope change): stale top-7 exclusions must be reset.
    fireEvent.click(screen.getByRole("button", { name: /^90D$/i }));

    await waitFor(() => {
      expect(searchHistory.length).toBeGreaterThanOrEqual(1);
    });
    expect(searchHistory.at(-1)?.carrier).toBe(OTHER_CARRIER_KEY);
    expect(searchHistory.at(-1)?.excludeCarriers).toBeUndefined();

    await waitFor(() => {
      expect(
        rowRequests.some(
          (req) =>
            req.dateFrom !== "2026-03-01" &&
            req.excludeCarriers?.length === newScopeCarriers.length,
        ),
      ).toBe(true);
    });

    // No plot.shipmentRows request ever ran with empty/missing excludeCarriers
    // or carried the stale top-7 list into the new window.
    for (const req of rowRequests) {
      expect(req.carrier).toBe(OTHER_CARRIER_KEY);
      expect(req.excludeCarriers?.length).toBeGreaterThan(0);
    }
    const newWindowRequests = rowRequests.filter(
      (req) => req.dateFrom !== "2026-03-01",
    );
    for (const req of newWindowRequests) {
      expect(req.excludeCarriers).toEqual(newScopeCarriers.map((c) => c.key));
    }

    // Switching timing view also clears explicit excludeCarriers.
    fireEvent.click(screen.getByRole("button", { name: /Notice → delivery/i }));
    await waitFor(() => {
      expect(searchHistory.at(-1)?.view).toBe("notice");
    });
    expect(searchHistory.at(-1)?.excludeCarriers).toBeUndefined();
  });

  it("keeps Filter report disabled when an unapplicable 21-carrier activity Other row is highlighted alongside a delivery bucket", async () => {
    const activity21 = Array.from({ length: 21 }, (_, idx) => ({
      key: testShortcode("vendor", `VND-A${idx + 1}`),
      label: `Activity Carrier ${idx + 1}`,
    }));
    const delivery2 = activity21.slice(0, 2);
    const deliveryBuckets = [
      {
        key: "2026-03-w1",
        label: "Mar 1–15",
        start: "2026-03-01",
        end: "2026-03-15",
        isPartial: false,
      },
      {
        key: "2026-03-w2",
        label: "Mar 16–31",
        start: "2026-03-16",
        end: "2026-03-31",
        isPartial: false,
      },
    ];

    const searchHistory: ShipmentsInsightsSearch[] = [];
    const rowRequests: PlotShipmentRowsInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        const typed = input as PlotQueryInput;
        const isVolume = typed.series.some(
          (s) => s.metric === "shipment.count",
        );
        return {
          ok: true,
          data: buildSyntheticPlotOutput(
            typed,
            isVolume ? activity21 : delivery2,
            {
              includeOther: isVolume,
              buckets: isVolume ? undefined : deliveryBuckets,
            },
          ),
        };
      }
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        rowRequests.push(typed);
        return { ok: true, data: buildSyntheticRowsOutput(typed) };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    function StatefulInsights({
      initialSearch,
    }: {
      initialSearch: ShipmentsInsightsSearch;
    }) {
      const [search, setSearch] =
        useState<ShipmentsInsightsSearch>(initialSearch);
      return (
        <ShipmentsInsights
          search={search}
          onSearchChange={(next) => {
            searchHistory.push(next);
            setSearch(next);
          }}
        />
      );
    }

    const Wrapper = harness.wrapper;
    render(
      <Wrapper>
        <StatefulInsights
          initialSearch={{ from: "2026-03-01", to: "2026-03-31" }}
        />
      </Wrapper>,
    );

    const activityOtherRow = await screen.findByText(/Other \(1\) · activity/i);
    fireEvent.click(activityOtherRow);

    const filterButton = await screen.findByRole("button", {
      name: /^Filter report$/i,
    });
    expect((filterButton as HTMLButtonElement).disabled).toBe(true);

    // Also highlight a delivery bucket: Filter report must stay disabled and
    // never submit a date-only filter that broadens to all carriers.
    const bucketButton = screen.getByRole("button", { name: /Mar 1–15/i });
    fireEvent.click(bucketButton);
    expect((filterButton as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(filterButton);
    expect(searchHistory).toHaveLength(0);

    // Un-highlighting the unapplicable Other carrier re-enables applying the
    // delivery bucket on its own.
    fireEvent.click(activityOtherRow);
    expect((filterButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(filterButton);

    await waitFor(() => {
      expect(searchHistory).toHaveLength(1);
    });
    expect(searchHistory[0]).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      deliveryFrom: "2026-03-01",
      deliveryTo: "2026-03-15",
    });
    expect(rowRequests.at(-1)?.carrier).toBeUndefined();
  });

  it("preserves applied activity and restored URL Other exclusions across delivery-only changes while keeping delivery-derived Other dynamic", async () => {
    const carrierA = {
      key: testShortcode("vendor", "VND-SIBA"),
      label: "Carrier A",
    };
    const carrierB = {
      key: testShortcode("vendor", "VND-SIBB"),
      label: "Carrier B",
    };
    const deliveryBuckets = [
      {
        key: "2026-03-w1",
        label: "Mar 1–15",
        start: "2026-03-01",
        end: "2026-03-15",
        isPartial: false,
      },
      {
        key: "2026-03-w2",
        label: "Mar 16–31",
        start: "2026-03-16",
        end: "2026-03-31",
        isPartial: false,
      },
    ];

    function mountCohortInsights(opts: {
      initialSearch: ShipmentsInsightsSearch;
      deliveryHasOther?: boolean;
      bucketDeliveryCarriers?: readonly { key: string; label: string }[];
    }) {
      const searchHistory: ShipmentsInsightsSearch[] = [];
      const rowRequests: PlotShipmentRowsInput[] = [];
      const harness = createBrowserTestHarness();
      disposeHarness = harness.dispose;
      restoreDispatch = overrideOperationDispatch(
        async (operationId, input) => {
          if (operationId === "plot.query") {
            const typed = input as PlotQueryInput;
            const isVolume = typed.series.some(
              (s) => s.metric === "shipment.count",
            );
            const isSubBucket =
              typed.dateFrom === "2026-03-01" && typed.dateTo === "2026-03-15";
            if (isVolume) {
              return {
                ok: true,
                data: buildSyntheticPlotOutput(typed, [carrierA], {
                  includeOther: true,
                }),
              };
            }
            return {
              ok: true,
              data: buildSyntheticPlotOutput(
                typed,
                isSubBucket && opts.bucketDeliveryCarriers
                  ? opts.bucketDeliveryCarriers
                  : [carrierA, carrierB],
                {
                  includeOther: Boolean(opts.deliveryHasOther),
                  buckets: isSubBucket
                    ? [deliveryBuckets[0]!]
                    : deliveryBuckets,
                },
              ),
            };
          }
          if (operationId === "plot.shipmentRows") {
            const typed = input as PlotShipmentRowsInput;
            rowRequests.push(typed);
            return { ok: true, data: buildSyntheticRowsOutput(typed) };
          }
          throw new Error(`Unexpected operation: ${operationId}`);
        },
      );

      function StatefulInsights() {
        const [search, setSearch] = useState<ShipmentsInsightsSearch>(
          opts.initialSearch,
        );
        return (
          <ShipmentsInsights
            search={search}
            onSearchChange={(next) => {
              searchHistory.push(next);
              setSearch(next);
            }}
          />
        );
      }

      const Wrapper = harness.wrapper;
      const rendered = render(
        <Wrapper>
          <StatefulInsights />
        </Wrapper>,
      );
      const cleanup = () => {
        rendered.unmount();
        restoreDispatch?.();
        restoreDispatch = null;
        disposeHarness?.();
        disposeHarness = null;
      };
      return { cleanup, searchHistory, rowRequests };
    }

    // 1. Combined: highlight activity Other ([A]) + delivery bucket together.
    {
      const { cleanup, searchHistory, rowRequests } = mountCohortInsights({
        initialSearch: { from: "2026-03-01", to: "2026-03-31" },
      });
      fireEvent.click(await screen.findByText(/Other \(1\) · activity/i));
      fireEvent.click(screen.getByRole("button", { name: /Mar 1–15/i }));
      fireEvent.click(screen.getByRole("button", { name: /^Filter report$/i }));

      await waitFor(() => {
        expect(
          rowRequests.some(
            (r) =>
              r.carrier === OTHER_CARRIER_KEY &&
              r.dateFrom === "2026-03-01" &&
              r.dateTo === "2026-03-15",
          ),
        ).toBe(true);
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA.key],
        deliveryFrom: "2026-03-01",
        deliveryTo: "2026-03-15",
      });
      const combinedReq = rowRequests.find(
        (r) =>
          r.carrier === OTHER_CARRIER_KEY &&
          r.dateFrom === "2026-03-01" &&
          r.dateTo === "2026-03-15",
      );
      expect(combinedReq?.excludeCarriers).toEqual([carrierA.key]);
      cleanup();
    }

    // 2. Sequential: apply activity Other ([A]) first, then delivery bucket,
    // then clear delivery bucket. Exclusions stay [A] (never losing B).
    let savedUrl: string;
    {
      const { cleanup, searchHistory, rowRequests } = mountCohortInsights({
        initialSearch: { from: "2026-03-01", to: "2026-03-31" },
      });
      fireEvent.click(await screen.findByText(/Other \(1\) · activity/i));
      fireEvent.click(screen.getByRole("button", { name: /^Filter report$/i }));

      await waitFor(() => {
        expect(rowRequests.some((r) => r.carrier === OTHER_CARRIER_KEY)).toBe(
          true,
        );
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA.key],
      });
      savedUrl = buildShipmentsInsightsUrl(
        "/shipments/insights",
        searchHistory.at(-1)!,
      );

      // Apply delivery bucket afterward.
      fireEvent.click(screen.getByRole("button", { name: /Mar 1–15/i }));
      fireEvent.click(screen.getByRole("button", { name: /^Filter report$/i }));

      await waitFor(() => {
        expect(
          rowRequests.some(
            (r) =>
              r.carrier === OTHER_CARRIER_KEY &&
              r.dateFrom === "2026-03-01" &&
              r.dateTo === "2026-03-15",
          ),
        ).toBe(true);
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA.key],
        deliveryFrom: "2026-03-01",
        deliveryTo: "2026-03-15",
      });
      const bucketReq = rowRequests.find(
        (r) =>
          r.carrier === OTHER_CARRIER_KEY &&
          r.dateFrom === "2026-03-01" &&
          r.dateTo === "2026-03-15",
      );
      expect(bucketReq?.excludeCarriers).toEqual([carrierA.key]);

      // Clearing delivery filter keeps explicit activity exclusions [A].
      fireEvent.click(
        screen.getByRole("button", { name: /Remove delivery date filter/i }),
      );
      await waitFor(() => {
        expect(searchHistory.at(-1)?.deliveryFrom).toBeUndefined();
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA.key],
      });
      for (const req of rowRequests.filter(
        (r) => r.carrier === OTHER_CARRIER_KEY,
      )) {
        expect(req.excludeCarriers).toEqual([carrierA.key]);
      }

      cleanup();
    }

    // 3. Reload / restored URL: parse saved URL and apply + clear delivery bucket.
    {
      const reloadedSearch = parseShipmentsInsightsSearch(
        Object.fromEntries(
          new URL(savedUrl, "https://example.test").searchParams,
        ),
      );
      expect(reloadedSearch).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
        excludeCarriers: [carrierA.key],
      });

      const { cleanup, searchHistory, rowRequests } = mountCohortInsights({
        initialSearch: reloadedSearch,
      });
      await waitFor(() => {
        expect(rowRequests).toHaveLength(1);
      });
      expect(rowRequests[0]?.excludeCarriers).toEqual([carrierA.key]);

      fireEvent.click(await screen.findByRole("button", { name: /Mar 1–15/i }));
      fireEvent.click(screen.getByRole("button", { name: /^Filter report$/i }));

      await waitFor(() => {
        expect(
          rowRequests.some(
            (r) =>
              r.dateFrom === "2026-03-01" &&
              r.dateTo === "2026-03-15" &&
              r.carrier === OTHER_CARRIER_KEY,
          ),
        ).toBe(true);
      });
      expect(searchHistory.at(-1)?.excludeCarriers).toEqual([carrierA.key]);
      for (const req of rowRequests) {
        expect(req.excludeCarriers).toEqual([carrierA.key]);
      }

      cleanup();
    }

    // 4. Delivery-derived Other stays dynamic: omits URL excludeCarriers so
    // delivery-only changes recompute the new bucket's delivery siblings.
    {
      const { cleanup, searchHistory, rowRequests } = mountCohortInsights({
        initialSearch: { from: "2026-03-01", to: "2026-03-31" },
        deliveryHasOther: true,
        bucketDeliveryCarriers: [carrierA],
      });
      fireEvent.click(await screen.findByText(/^Other \(1\) · delivery$/i));
      fireEvent.click(screen.getByRole("button", { name: /^Filter report$/i }));

      await waitFor(() => {
        expect(
          rowRequests.some(
            (r) =>
              r.carrier === OTHER_CARRIER_KEY &&
              r.dateTo === "2026-03-31" &&
              r.excludeCarriers?.length === 2,
          ),
        ).toBe(true);
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
      });
      const outerDeliveryReq = rowRequests.find(
        (r) => r.carrier === OTHER_CARRIER_KEY && r.dateTo === "2026-03-31",
      );
      expect(outerDeliveryReq?.excludeCarriers).toEqual([
        carrierA.key,
        carrierB.key,
      ]);

      // Applying a delivery bucket recomputes fresh delivery exclusions ([A]).
      fireEvent.click(screen.getByRole("button", { name: /Mar 1–15/i }));
      fireEvent.click(screen.getByRole("button", { name: /^Filter report$/i }));

      await waitFor(() => {
        expect(
          rowRequests.some(
            (r) =>
              r.carrier === OTHER_CARRIER_KEY &&
              r.dateFrom === "2026-03-01" &&
              r.dateTo === "2026-03-15",
          ),
        ).toBe(true);
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
        deliveryFrom: "2026-03-01",
        deliveryTo: "2026-03-15",
      });
      const bucketDeliveryReq = rowRequests.find(
        (r) =>
          r.carrier === OTHER_CARRIER_KEY &&
          r.dateFrom === "2026-03-01" &&
          r.dateTo === "2026-03-15",
      );
      expect(bucketDeliveryReq?.excludeCarriers).toEqual([carrierA.key]);

      // Clearing delivery filter keeps excludeCarriers undefined and recomputes
      // the outer delivery window's [A, B] exclusions.
      fireEvent.click(
        screen.getByRole("button", { name: /Remove delivery date filter/i }),
      );
      await waitFor(() => {
        expect(searchHistory.at(-1)?.deliveryFrom).toBeUndefined();
      });
      expect(searchHistory.at(-1)).toEqual({
        from: "2026-03-01",
        to: "2026-03-31",
        carrier: OTHER_CARRIER_KEY,
      });
      cleanup();
    }
  });
});

describe("carrier volume report", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  afterEach(() => {
    restoreDispatch?.();
    disposeHarness?.();
  });

  const carrier = testShortcode("vendor", "VND-AAA");

  function setup() {
    const queries: PlotQueryInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.catalog") {
        return {
          ok: true,
          data: {
            metrics: [...PLOT_METRICS],
            presets: [...PLOT_PRESETS],
            healthAuthorized: false,
          },
        };
      }
      if (operationId === "plot.query") {
        const typed = input as PlotQueryInput;
        queries.push(typed);
        return {
          ok: true,
          data: buildSyntheticPlotOutput(typed, [
            { key: carrier, label: "Carrier Alpha" },
          ]),
        };
      }
      if (operationId === "plot.shipmentRows") {
        return {
          ok: true,
          data: buildSyntheticRowsOutput(input as PlotShipmentRowsInput),
        };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });
    return { Wrapper: harness.wrapper, queries };
  }

  const carrierVolumeQueries = (queries: readonly PlotQueryInput[]) =>
    queries.filter((query) =>
      query.series.some(
        (series) =>
          series.metric === "shipment.count" && series.groupBy === "carrier",
      ),
    );

  // The shipments page still reads carrier volume for its table. Explore must
  // read the same window, comparison and carrier from the link it is given.
  it.each([
    ["a fixed window", "from=2026-01-01&to=2026-03-31", undefined],
    [
      "a carrier, both date filters, and Trends",
      `from=2026-01-01&to=2026-06-30&breakdown=trends&carrier=${carrier}&deliveryFrom=2026-03-01&deliveryTo=2026-03-31&activityFrom=2026-02-01&activityTo=2026-02-28`,
      "trends",
    ],
    [
      "a delivery filter that leaves activity alone",
      "from=2026-01-01&to=2026-06-30&deliveryFrom=2026-03-01&deliveryTo=2026-03-31",
      undefined,
    ],
    ["all time", "from=all", undefined],
    [
      "all time with an activity filter",
      "from=all&breakdown=percent&activityFrom=2026-02-01&activityTo=2026-02-28",
      "percent",
    ],
    ["unknown carriers", `carrier=${UNKNOWN_CARRIER_KEY}`, undefined],
  ])(
    "opens in Explore over the same shipments for %s",
    async (_label, saved, breakdown) => {
      const { Wrapper, queries } = setup();
      const view = render(
        <Wrapper>
          <ShipmentsInsights
            search={parseShipmentsInsightsSearch(
              Object.fromEntries(new URLSearchParams(saved)),
            )}
            onSearchChange={() => {}}
          />
        </Wrapper>,
      );
      // Dates settle once an all-time read reports its real bounds.
      expect(await screen.findByText(/^\d+ shipments? · /)).toBeTruthy();
      const link = screen.getByRole("link", { name: "Open volume report" });
      const [before, ...repeats] = carrierVolumeQueries(queries);
      expect(repeats).toEqual([]);
      const href = new URL(link.getAttribute("href")!, "https://example.test");
      view.unmount();
      queries.length = 0;

      const search = exploreSearchSchema.parse(defaultParseSearch(href.search));
      expect(href.pathname).toBe("/explore");
      expect(search.preset).toBe("shipments-carrier-volume");
      expect(search.view).toBe("rows");
      expect(search.breakdown ?? "amount").toBe(breakdown ?? "amount");
      render(
        <Wrapper>
          <ExploreWorkbench
            search={search}
            onSearchChange={() => {}}
            renderCanvas={() => <div />}
          />
        </Wrapper>,
      );
      await waitFor(() => expect(queries).toHaveLength(1), { timeout: 5000 });
      const scope = (query: PlotQueryInput) => ({
        dateFrom: query.dateFrom,
        dateTo: query.dateTo,
        granularity: query.granularity,
        compare: query.compare,
        trimLeadingEmpty: query.trimLeadingEmpty,
        carrier: query.series[0]?.filters?.carrier,
      });
      expect(scope(queries[0]!)).toEqual(scope(before!));
    },
  );

  it("clears a carrier highlight even after window changes remove that carrier row, surfaces volume query errors, suppresses mixed-cohort legacy counts, and recovers out-of-range pages", async () => {
    const carrierA = testShortcode("vendor", "VND-HA");
    const carrierB = testShortcode("vendor", "VND-HB");
    let failVolume = false;
    let onlyCarrierB = false;
    const searchUpdates: ShipmentsInsightsSearch[] = [];

    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.query") {
        const typed = input as PlotQueryInput;
        const isVolume = typed.series.some(
          (s) => s.metric === "shipment.count" && s.groupBy === "carrier",
        );
        if (isVolume && failVolume) {
          return {
            ok: false,
            error: {
              code: "INTERNAL",
              message: "Volume backend failed",
              status: 500,
              retryable: false,
            },
          };
        }
        const carriers = onlyCarrierB
          ? [{ key: carrierB, label: "Carrier B" }]
          : [
              { key: carrierA, label: "Carrier A" },
              { key: carrierB, label: "Carrier B" },
            ];
        return {
          ok: true,
          data: buildSyntheticPlotOutput(typed, carriers),
        };
      }
      if (operationId === "plot.shipmentRows") {
        const typed = input as PlotShipmentRowsInput;
        const base = buildSyntheticRowsOutput(typed);
        return {
          ok: true,
          data: {
            ...base,
            legacyTimeBasisCount: 1,
            filteredTotal: 3,
            rows: typed.page > 1 ? [] : base.rows,
          },
        };
      }
      throw new Error(`Unexpected operation: ${operationId}`);
    });

    function StatefulInsights({
      initialSearch,
    }: {
      initialSearch: ShipmentsInsightsSearch;
    }) {
      const [search, setSearch] =
        useState<ShipmentsInsightsSearch>(initialSearch);
      return (
        <ShipmentsInsights
          search={search}
          onSearchChange={(next) => {
            searchUpdates.push(next);
            setSearch(next);
          }}
        />
      );
    }

    const Wrapper = harness.wrapper;
    const view = render(
      <Wrapper>
        <StatefulInsights
          initialSearch={{
            from: "2026-03-01",
            to: "2026-03-31",
            carrier: UNKNOWN_CARRIER_KEY,
            page: 2,
          }}
        />
      </Wrapper>,
    );

    // 07-421: Out-of-range page with filteredTotal > 0 offers valid-page recovery.
    const goToPage1 = await screen.findByRole("button", {
      name: /Go to page 1/i,
    });
    fireEvent.click(goToPage1);
    await waitFor(() => {
      expect(searchUpdates.at(-1)?.page).toBeUndefined();
    });

    // 07-432: Synthetic carrier scope suppresses scoped legacyTimeBasisCount in overall methodology.
    fireEvent.click(screen.getByRole("button", { name: /How calculated/i }));
    const coverageLabel = screen.getByText("Coverage");
    expect(coverageLabel.parentElement?.textContent).not.toMatch(
      /legacy date basis/i,
    );

    // 07-417: Highlight Carrier A, then switch window so only Carrier B remains; Clear highlight still clears it.
    fireEvent.click(screen.getByText("Carrier A").closest("tr")!);
    expect(screen.getByText(/Highlighted:/i)).toBeInTheDocument();
    onlyCarrierB = true;
    fireEvent.click(screen.getByRole("button", { name: /^90D$/i }));
    await waitFor(() => {
      expect(screen.queryByText("Carrier A")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /Clear highlight/i }));
    expect(screen.queryByText(/Highlighted:/i)).toBeNull();

    // 07-435: Unproven Other scope (explicit invalid []) disables Open volume report just like Open in Explore.
    view.unmount();
    const viewInvalidOther = render(
      <Wrapper>
        <ShipmentsInsights
          search={{
            from: "2026-03-01",
            to: "2026-03-31",
            carrier: OTHER_CARRIER_KEY,
            excludeCarriers: [],
          }}
          onSearchChange={() => {}}
        />
      </Wrapper>,
    );
    expect(
      await screen.findByRole("button", { name: "Open volume report" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("link", { name: "Open volume report" }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: /Open in Explore/i })).toBeNull();
    viewInvalidOther.unmount();

    // 07-433: Volume query error surfaces instead of showing 0 total shipments.
    failVolume = true;
    render(
      <Wrapper>
        <ShipmentsInsights
          search={{ from: "2026-04-01", to: "2026-04-30" }}
          onSearchChange={() => {}}
        />
      </Wrapper>,
    );
    expect(
      await screen.findByText(/Activity volume unavailable/i),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Volume backend failed/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/0 total shipments/i)).toBeNull();
  });
});
