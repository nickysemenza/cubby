import type {
  PlotQueryInput,
  PlotQueryOutput,
  PlotShipmentRowsInput,
  PlotShipmentRowsOutput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ShipmentExploreEvidence } from "./shipment-explore-evidence";
import {
  buildShipmentRowsQueryInput,
  encodeShippingRowsInput,
  OTHER_CARRIER_KEY,
  parseShippingRowsParam,
  UNKNOWN_CARRIER_KEY,
} from "./shipment-timing-model";
import { ShipmentsInsights } from "./shipments-insights";
import {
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
): PlotQueryOutput {
  const buckets = [
    {
      key: "2026-03",
      label: "Mar 2026",
      start: input.dateFrom,
      end: input.dateTo,
      isPartial: false,
    },
  ];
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
        return namedCarriers.map((carrier, rank) => ({
          ...baseSeries,
          id: `${requestId}:${carrier.key}`,
          label: carrier.label,
          rank,
          breakdownKey: carrier.key,
          breakdownLabel: carrier.label,
          values: [isTiming ? 4 : 3],
          total: isTiming ? 4 : 3,
          count: 3,
          meta: isTiming
            ? { sampleCounts: [3], eligibleCounts: [3], exclusions: [] }
            : undefined,
        }));
      }
      return [
        {
          ...baseSeries,
          id: requestId,
          label: req.metric,
          rank: 0,
          breakdownKey: null,
          breakdownLabel: null,
          values: [namedCarriers.length > 0 ? 4 : null],
          total: namedCarriers.length > 0 ? 4 : null,
          count: namedCarriers.length > 0 ? 3 : 0,
          meta: isTiming
            ? {
                sampleCounts: [namedCarriers.length > 0 ? 3 : 0],
                eligibleCounts: [namedCarriers.length > 0 ? 3 : 0],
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
    expect(newWindowRequests.length).toBeGreaterThanOrEqual(1);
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
});
