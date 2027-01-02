import {
  PLOT_METRICS,
  PLOT_PRESETS,
  type PlotQueryInput,
  type PlotQueryOutput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import type { ExploreSearch } from "./explore-search";
import {
  ExploreWorkbench,
  type ExploreWorkbenchSlots,
} from "./explore-workbench";
import type { PlotCanvasProps } from "./plot-canvas";

function renderSyntheticCanvas({
  title,
  data,
  trendline,
  defaultTrendline,
  headerControls,
  onSeriesClick,
}: PlotCanvasProps) {
  return (
    <div
      data-testid={`plot-canvas-${title ?? "untitled"}`}
      data-trendline={trendline ?? defaultTrendline ?? ""}
    >
      <div className="flex items-center justify-between">
        <h3>{title}</h3>
        <div>{headerControls}</div>
      </div>
      {data.series.map((s) => (
        <button
          key={s.id}
          type="button"
          onClick={() =>
            onSeriesClick?.({
              series: s,
              bucketIndex: 0,
              bucket: data.buckets[0] ?? null,
              value: s.values[0] ?? s.total,
              buckets: data.buckets,
            })
          }
        >
          Select {s.label}
        </button>
      ))}
    </div>
  );
}

function buildSyntheticQueryOutput(input: PlotQueryInput): PlotQueryOutput {
  const first = input.series[0]!;
  const isShipment = first.metric.startsWith("shipment.");
  const carrierFilter = first.filters?.carrier;
  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    granularity: input.granularity,
    compare: input.compare,
    compareRange: null,
    buckets: [
      {
        key: "2026-01",
        label: "Jan 2026",
        start: "2026-01-01",
        end: "2026-01-31",
        isPartial: false,
      },
      {
        key: "2026-02",
        label: "Feb 2026",
        start: "2026-02-01",
        end: "2026-02-28",
        isPartial: false,
      },
    ],
    series: [
      {
        id: `${first.metric}:alpha`,
        requestId: "s0",
        metric: first.metric,
        label: isShipment ? "Parcel Alpha" : "Category Alpha",
        unit: isShipment ? "count" : "currency_cents",
        missingPolicy: "zero",
        aggregation: isShipment ? "count" : "sum",
        role: "named",
        rank: 0,
        additive: true,
        countNoun: isShipment
          ? ["shipment", "shipments"]
          : ["expense", "expenses"],
        semanticTone: null,
        breakdownKey: isShipment
          ? testShortcode("vendor", "parcel")
          : testShortcode("spendingCategory", "category"),
        breakdownLabel: isShipment ? "Parcel Alpha" : "Category Alpha",
        emoji: null,
        values: carrierFilter ? [2, 3] : [5, 7],
        compareValues: null,
        total: carrierFilter ? 5 : 12,
        compareTotal: null,
        count: carrierFilter ? 5 : 12,
        drill: null,
        meta: { sampleCount: carrierFilter ? 5 : 12 },
      },
    ],
    warnings: [],
  };
}

function Harness({
  initialSearch = {},
  slots,
  onNavigate,
}: {
  onNavigate?: (search: ExploreSearch) => void;
  initialSearch?: ExploreSearch;
  slots?: ExploreWorkbenchSlots;
}) {
  const [search, setSearch] = useState<ExploreSearch>(initialSearch);
  return (
    <div>
      <ExploreWorkbench
        search={search}
        slots={slots}
        renderCanvas={renderSyntheticCanvas}
        onSearchChange={(next) => {
          onNavigate?.(next);
          setSearch(next);
        }}
      />
      <output data-testid="serialized-search">{JSON.stringify(search)}</output>
    </div>
  );
}

describe("ExploreWorkbench Market desk", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  afterEach(() => {
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
  });

  function setupHarness(queries: PlotQueryInput[] = []) {
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.catalog") {
        return {
          ok: true,
          data: {
            metrics: [...PLOT_METRICS],
            presets: [...PLOT_PRESETS],
            healthAuthorized: true,
          },
        };
      }
      if (operationId === "plot.query") {
        queries.push(input as PlotQueryInput);
        return {
          ok: true,
          data: buildSyntheticQueryOutput(input as PlotQueryInput),
        };
      }
      throw new Error(`Unexpected operation in test: ${operationId}`);
    });
    return harness;
  }

  it("renders an incomplete panel without validating or fetching an empty query", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    render(
      <Wrapper>
        <Harness
          initialSearch={{
            v: 2,
            panels: JSON.stringify([{ id: "p1", title: "Incomplete" }]),
          }}
        />
      </Wrapper>,
    );
    expect(await screen.findByText(/No valid measures/)).toBeTruthy();
    expect(queries).toEqual([]);
  });

  it("keeps previous-period comparison on a bounded activity filter in an all-time report", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    render(
      <Wrapper>
        <Harness
          initialSearch={{
            v: 2,
            from: "all",
            panels: JSON.stringify([
              {
                id: "p1",
                compare: "previous_period",
                series: [{ metric: "shipment.count", groupBy: "carrier" }],
              },
            ]),
            filters: JSON.stringify([
              {
                id: "activity",
                l: "Shipment activity",
                d: {
                  from: "2025-03-01",
                  to: "2025-03-31",
                  basis: "shipment_activity",
                  label: "March",
                },
              },
            ]),
          }}
        />
      </Wrapper>,
    );
    await waitFor(
      () =>
        expect(queries[0]).toMatchObject({
          dateFrom: "2025-03-01",
          dateTo: "2025-03-31",
          compare: "previous_period",
        }),
      { timeout: 5000 },
    );
  });
  it("never queries a broader population before catalog resolution and drops stale evidence after reset", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    const carrier = testShortcode("vendor", "parcel");
    render(
      <Wrapper>
        <Harness
          initialSearch={{
            v: 2,
            preset: "shipments-carrier-volume",
            filters: JSON.stringify([
              { id: "parcel", k: "carrier", v: carrier, l: "Carrier Alpha" },
            ]),
          }}
        />
      </Wrapper>,
    );
    const selection = await screen.findByText(
      "Select Parcel Alpha",
      {},
      { timeout: 10000 },
    );
    expect(queries.length).toBeGreaterThan(0);
    expect(
      queries.every((q) => q.series[0]?.filters?.carrier === carrier),
    ).toBe(true);
    fireEvent.click(selection);
    expect(await screen.findByText("Highlighted")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(screen.queryByText("Highlighted")).toBeNull());
    await waitFor(() =>
      expect(queries.at(-1)?.series[0]?.filters?.carrier).toBeUndefined(),
    );
  });

  it("renders watchlist with units/aggregation, supports highlight-first then Filter report, and Escape clears highlight only", async () => {
    const { wrapper: Wrapper } = setupHarness();

    render(
      <Wrapper>
        <Harness
          initialSearch={{
            v: 2,
            desk: "pair",
            panels: JSON.stringify([
              {
                id: "p1",
                presetId: "shipments-carrier-volume",
                series: [
                  { metric: "shipment.count", groupBy: "carrier", topN: 7 },
                ],
                layout: "breakdown",
              },
              {
                id: "p2",
                presetId: "finance-spending-by-category",
                series: [
                  {
                    metric: "expense.spending_net",
                    groupBy: "spendingCategory",
                    topN: 7,
                  },
                ],
                layout: "breakdown",
              },
            ]),
          }}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Select Parcel Alpha")).toBeTruthy();
      expect(screen.getByText("Select Category Alpha")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Select Parcel Alpha"));

    await waitFor(() => {
      expect(screen.getByText("Highlighted")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /Filter report/ }),
      ).toBeTruthy();
    });
    expect(screen.queryByText("Report filters")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("Highlighted")).toBeNull();
    });

    fireEvent.click(screen.getByText("Select Parcel Alpha"));
    const filterBtn = await screen.findByRole("button", {
      name: /Filter report/,
    });
    fireEvent.click(filterBtn);

    await waitFor(() => {
      expect(screen.getByText("Report filters")).toBeTruthy();
      expect(screen.getByText("Carrier: Parcel Alpha")).toBeTruthy();
      expect(screen.getAllByText("Unfiltered").length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => {
      expect(screen.queryByText("Report filters")).toBeNull();
    });
  });

  it("mounts ROOT extension slots (formulaBuilder, eventBands, pivotTable, specializedReportBanner)", async () => {
    const { wrapper: Wrapper } = setupHarness();

    render(
      <Wrapper>
        <Harness
          initialSearch={{ view: "pivot" }}
          slots={{
            specializedReportBanner: () => <div>Custom report banner</div>,
            formulaBuilder: () => <button type="button">Formula slot</button>,
            eventBands: () => <div>Event bands strip</div>,
            pivotTable: () => <div>Custom 3-way pivot</div>,
          }}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Custom report banner")).toBeTruthy();
      expect(screen.getByText("Formula slot")).toBeTruthy();
      expect(screen.getByText("Event bands strip")).toBeTruthy();
      expect(screen.getByText("Custom 3-way pivot")).toBeTruthy();
    });
  });

  it.each([
    { kind: "generated", customTitle: undefined },
    { kind: "custom", customTitle: "Synthetic spending and deliveries" },
  ])(
    "handles a $kind panel title when removing its first measure",
    async ({ customTitle }) => {
      const { wrapper: Wrapper } = setupHarness();
      const title =
        customTitle ??
        PLOT_METRICS.find((metric) => metric.id === "shipment.count")!.label;
      const initialSearch: ExploreSearch = {
        v: 2,
        desk: "pair",
        panels: JSON.stringify([
          {
            id: "p1",
            title,
            series: [
              { metric: "shipment.count", seriesKey: "s0" },
              { metric: "expense.spending_net", seriesKey: "s1" },
            ],
          },
          {
            id: "p2",
            title: "Synthetic deliveries",
            series: [{ metric: "shipment.count" }],
          },
        ]),
      };
      render(
        <Wrapper>
          <Harness initialSearch={initialSearch} />
        </Wrapper>,
      );
      expect(
        await screen.findByRole("heading", { name: title, level: 3 }),
      ).toBeVisible();
      fireEvent.click(
        await screen.findByRole("button", { name: "Remove Shipments" }),
      );
      const remaining = PLOT_METRICS.find(
        (metric) => metric.id === "expense.spending_net",
      )!.shortLabel;
      await waitFor(() => {
        const search = JSON.parse(
          screen.getByTestId("serialized-search").textContent ?? "{}",
        ) as ExploreSearch;
        const panels = JSON.parse(search.panels ?? "[]");
        expect(panels[0]?.series).toEqual([
          { metric: "expense.spending_net", seriesKey: "s1" },
        ]);
      });
      expect(
        await screen.findByRole("heading", {
          name: customTitle ?? remaining,
          level: 3,
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("heading", { name: "Synthetic deliveries", level: 3 }),
      ).toBeVisible();
    },
  );

  it("shows an inline notice for legacy custom formula links, opens Explore cleanly, and renders zero formula editor controls", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    const initialSearch: ExploreSearch = {
      series: JSON.stringify([
        { metric: "shipment.count", seriesKey: "s0" },
        { metric: "expense.spending_net", seriesKey: "s1" },
      ]),
      formula: JSON.stringify({
        v: 1,
        formulas: [
          {
            id: "linked",
            label: "Package total",
            expression: { nodes: [{ op: "ref", requestId: "s0" }] },
          },
        ],
      }),
      fv: "1",
    };
    render(
      <Wrapper>
        <Harness initialSearch={initialSearch} />
      </Wrapper>,
    );
    expect(
      await screen.findByText(/Custom formulas are no longer supported/i),
    ).toBeTruthy();
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    expect(queries[0]?.formulas).toBeUndefined();
    expect(queries[0]?.series.map((s) => s.metric)).toEqual([
      "shipment.count",
      "expense.spending_net",
    ]);

    // Wait for lazy FormulaWorkspace to mount and confirm zero editor controls appear.
    expect(
      await screen.findByRole("button", { name: /Starters \(/ }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /New formula|Edit formula|Edit a copy/i,
      }),
    ).toBeNull();
  });

  it("loads a built-in formula starter with its formula query and detaches cleanly if a measure is removed", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    render(
      <Wrapper>
        <Harness initialSearch={{ starter: "money-refund-rate" }} />
      </Wrapper>,
    );
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    expect(queries[0]?.formulas?.map((f) => f.id)).toEqual(["refund-rate"]);

    // Wait for lazy FormulaWorkspace to mount and confirm zero editor controls appear.
    expect(
      await screen.findByRole("button", { name: /Starters \(/ }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /New formula|Edit formula|Edit a copy|Edit Refund rate|Copy Refund rate|Remove Refund rate/i,
      }),
    ).toBeNull();

    // Removing a measure detaches from the built-in starter and clears its formula cleanly.
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Credits" }),
    );
    await waitFor(() => {
      const serialized = JSON.parse(
        screen.getByTestId("serialized-search").textContent ?? "{}",
      ) as ExploreSearch;
      expect(serialized.starter).toBeUndefined();
      expect(serialized.formula).toBeUndefined();
      expect(serialized.fv).toBeUndefined();
    });
  });

  it("supports swapping panels in pair layout and undoing the swap", async () => {
    const { wrapper: Wrapper } = setupHarness();

    const onNavigate = vi.fn();
    render(
      <StrictMode>
        <Wrapper>
          <Harness
            onNavigate={onNavigate}
            initialSearch={{
              v: 2,
              desk: "pair",
              panels: JSON.stringify([
                {
                  id: "p1",
                  presetId: "shipments-carrier-volume",
                  series: [
                    { metric: "shipment.count", groupBy: "carrier", topN: 7 },
                  ],
                  layout: "breakdown",
                },
                {
                  id: "p2",
                  presetId: "finance-spending-by-category",
                  series: [
                    {
                      metric: "expense.spending_net",
                      groupBy: "spendingCategory",
                      topN: 7,
                    },
                  ],
                  layout: "breakdown",
                },
              ]),
            }}
          />
        </Wrapper>
      </StrictMode>,
    );

    const swapBtn = await screen.findByRole("button", { name: "Swap panels" });
    fireEvent.click(swapBtn);

    await waitFor(() => {
      const serialized =
        screen.getByTestId("serialized-search").textContent ?? "";
      const parsed = JSON.parse(serialized) as ExploreSearch;
      const panels = JSON.parse(parsed.panels!) as Array<{ id: string }>;
      expect(panels[0]!.id).toBe("p2");
      expect(panels[1]!.id).toBe("p1");
    });

    const undoBtn = screen.getByRole("button", { name: "Undo" });
    onNavigate.mockClear();
    fireEvent.click(undoBtn);
    expect(onNavigate).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      const serialized =
        screen.getByTestId("serialized-search").textContent ?? "";
      const parsed = JSON.parse(serialized) as ExploreSearch;
      const panels = JSON.parse(parsed.panels!) as Array<{ id: string }>;
      expect(panels[0]!.id).toBe("p1");
      expect(panels[1]!.id).toBe("p2");
    });
  });

  it("preserves layout-derived rolling trendline when selecting a lanes starter from FormulaWorkspace", async () => {
    const { wrapper: Wrapper } = setupHarness();
    render(
      <Wrapper>
        <Harness />
      </Wrapper>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Starters \(/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Order to package delivery/i }),
    );

    await waitFor(() => {
      const canvas = screen.getByTestId(
        "plot-canvas-Order to package delivery",
      );
      expect(canvas.getAttribute("data-trendline")).toBe("rolling");
    });
  });

  it("invokes slots.pivotTable lazily only when the inspector view is pivot", async () => {
    const pivotTable = vi.fn(() => (
      <div data-testid="custom-pivot-slot">Custom pivot</div>
    ));
    const { wrapper: Wrapper } = setupHarness();
    render(
      <Wrapper>
        <Harness slots={{ pivotTable }} />
      </Wrapper>,
    );

    await screen.findByRole("button", { name: "Pivot" });
    expect(pivotTable).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Pivot" }));
    expect(await screen.findByTestId("custom-pivot-slot")).toBeTruthy();
    expect(pivotTable).toHaveBeenCalled();
  });
});
