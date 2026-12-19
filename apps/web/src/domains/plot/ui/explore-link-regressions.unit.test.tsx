import {
  PLOT_METRICS,
  PLOT_PRESETS,
  type PlotQueryInput,
  type PlotQueryOutput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import type { ExploreSearch } from "./explore-search";
import { ExploreWorkbench } from "./explore-workbench";
import type { PlotCanvasProps } from "./plot-canvas";

function renderSyntheticCanvas({ title, data }: PlotCanvasProps) {
  return (
    <div data-testid={`plot-canvas-${title ?? "untitled"}`}>
      <h3>{title}</h3>
      <span>{data.series.map((s) => s.metric).join(",")}</span>
    </div>
  );
}

function buildSyntheticQueryOutput(input: PlotQueryInput): PlotQueryOutput {
  const first = input.series[0]!;
  const isShipment = first.metric.startsWith("shipment.");
  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    granularity: input.granularity,
    compare: input.compare,
    compareRange:
      input.compare === "previous_period"
        ? { dateFrom: "2025-02-01", dateTo: "2025-02-28" }
        : null,
    buckets: [
      {
        key: "2025-03",
        label: "Mar 2025",
        start: "2025-03-01",
        end: "2025-03-31",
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
        values: [5],
        compareValues: input.compare === "previous_period" ? [4] : null,
        total: 5,
        compareTotal: input.compare === "previous_period" ? 4 : null,
        count: 5,
        drill: null,
        meta: { sampleCount: 5 },
      },
    ],
    warnings: [],
  };
}

function Harness({ initialSearch }: { initialSearch: ExploreSearch }) {
  const [search, setSearch] = useState<ExploreSearch>(initialSearch);
  return (
    <div>
      <ExploreWorkbench
        search={search}
        renderCanvas={renderSyntheticCanvas}
        onSearchChange={(next) => setSearch(next)}
      />
      <output data-testid="serialized-search">{JSON.stringify(search)}</output>
    </div>
  );
}

describe("ExploreWorkbench link regressions", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  afterEach(() => {
    cleanup();
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
  });

  function setupHarness(queries: PlotQueryInput[]) {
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

  it("never queries unrelated spending for an incomplete paired panels link across load, view switch, and reload", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    const initialSearch: ExploreSearch = {
      v: 2,
      desk: "pair",
      panels: JSON.stringify([
        { id: "p1", series: [{ metric: "shipment.count" }] },
      ]),
    };

    const view = render(
      <Wrapper>
        <Harness initialSearch={initialSearch} />
      </Wrapper>,
    );

    await waitFor(
      () =>
        expect(
          queries.some((q) =>
            q.series.some((s) => s.metric === "shipment.count"),
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(
      queries.every((q) =>
        q.series.every((s) => s.metric === "shipment.count"),
      ),
    ).toBe(true);

    // Switch inspector to Rows so the workbench serializes the adjusted focus state
    fireEvent.click(screen.getByRole("tab", { name: "Rows" }));
    await waitFor(() => {
      const serialized = JSON.parse(
        screen.getByTestId("serialized-search").textContent ?? "{}",
      ) as ExploreSearch;
      expect(serialized.view).toBe("rows");
    });

    const serializedAfterSwitch = JSON.parse(
      screen.getByTestId("serialized-search").textContent ?? "{}",
    ) as ExploreSearch;
    expect(serializedAfterSwitch.desk).toBeUndefined();
    expect(serializedAfterSwitch.panels).toBeUndefined();

    // Reload from the serialized search and verify still zero spending queries
    view.unmount();
    queries.length = 0;
    render(
      <Wrapper>
        <Harness initialSearch={serializedAfterSwitch} />
      </Wrapper>,
    );

    await waitFor(
      () =>
        expect(
          queries.some((q) =>
            q.series.some((s) => s.metric === "shipment.count"),
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(
      queries.every((q) =>
        q.series.every((s) => s.metric === "shipment.count"),
      ),
    ).toBe(true);

    // Explicit interactive switch to Pair still expands the new second panel
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    await waitFor(() => {
      const serialized = JSON.parse(
        screen.getByTestId("serialized-search").textContent ?? "{}",
      ) as ExploreSearch;
      expect(serialized.desk).toBe("pair");
      expect(JSON.parse(serialized.panels ?? "[]")).toHaveLength(2);
    });
  });

  it("keeps previous-period comparison on a bounded all-time activity report across Rows, Pivot, Summary switches and reload", async () => {
    const queries: PlotQueryInput[] = [];
    const { wrapper: Wrapper } = setupHarness(queries);
    const initialSearch: ExploreSearch = {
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
    };

    const view = render(
      <Wrapper>
        <Harness initialSearch={initialSearch} />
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

    // Switch to Rows, Pivot, then back to Summary (chart)
    for (const [tabLabel, expectedView] of [
      ["Rows", "rows"],
      ["Pivot", "pivot"],
      ["Summary", undefined],
    ] as const) {
      fireEvent.click(screen.getByRole("tab", { name: tabLabel }));
      await waitFor(() => {
        const serialized = JSON.parse(
          screen.getByTestId("serialized-search").textContent ?? "{}",
        ) as ExploreSearch;
        expect(serialized.view).toBe(expectedView);
        expect(serialized.compare).toBe("previous_period");
      });
    }

    // Switch back to Rows and reload from the serialized link
    fireEvent.click(screen.getByRole("tab", { name: "Rows" }));
    await waitFor(() => {
      const serialized = JSON.parse(
        screen.getByTestId("serialized-search").textContent ?? "{}",
      ) as ExploreSearch;
      expect(serialized.view).toBe("rows");
      expect(serialized.compare).toBe("previous_period");
    });
    const rowsSearch = JSON.parse(
      screen.getByTestId("serialized-search").textContent ?? "{}",
    ) as ExploreSearch;

    view.unmount();
    queries.length = 0;
    render(
      <Wrapper>
        <Harness initialSearch={rowsSearch} />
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
    expect(queries.every((q) => q.compare === "previous_period")).toBe(true);
  });
});
