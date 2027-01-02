import {
  PLOT_METRICS,
  evaluatePlotFormula,
  type PlotFormulaRequest,
  type PlotFormulaStarter,
  type PlotMetricDescriptor,
  type PlotQueryOutput,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as echart from "~/ui/data-ink/echarts";

import { filterAuthorizedPlotStarters } from "./formula-starters-panel";
import {
  FormulaWorkspace,
  resolveFormulaDependencySeries,
} from "./formula-workspace";

const FINANCE_ONLY_METRICS: readonly PlotMetricDescriptor[] =
  PLOT_METRICS.filter((m) => m.domain === "finance");

const NON_HEALTH_METRICS: readonly PlotMetricDescriptor[] = PLOT_METRICS.filter(
  (m) =>
    !m.requiresHealthAccess && m.domain !== "health" && m.domain !== "coaching",
);

const REFUND_RATE_FORMULA: PlotFormulaRequest = {
  id: "refund-rate",
  label: "Refund rate",
  shortLabel: "Refund %",
  expression: {
    nodes: [
      { op: "ref", requestId: "credits", label: "Credits" },
      { op: "abs", input: 0 },
      { op: "ref", requestId: "gross", label: "Gross spend" },
      {
        op: "ratio",
        numerator: 1,
        denominator: 2,
        mode: "ratio_of_sums",
        scale: "percent",
      },
    ],
    root: 3,
  },
};

function makeFinanceQueryOutput(
  formulas: readonly PlotFormulaRequest[],
  options?: {
    grossValues?: (number | null)[];
    creditValues?: (number | null)[];
    deniedRequestIds?: ReadonlyMap<string, string>;
  },
): PlotQueryOutput {
  const creditValues = options?.creditValues ?? [-100, -250, -50];
  const grossValues = options?.grossValues ?? [1000, 1000, 500];
  const creditsTotal = creditValues.reduce<number>((a, v) => a + (v ?? 0), 0);
  const grossTotal = grossValues.reduce<number>((a, v) => a + (v ?? 0), 0);

  const series: PlotSeriesOut[] = [
    {
      id: "credits:total",
      requestId: "credits",
      metric: "expense.spending_credits",
      label: "Credits",
      unit: "currency_cents",
      missingPolicy: "zero",
      aggregation: "sum",
      role: "named",
      rank: 0,
      additive: true,
      countNoun: ["expense", "expenses"],
      semanticTone: "positive",
      breakdownKey: null,
      breakdownLabel: null,
      emoji: null,
      values: creditValues,
      compareValues: null,
      total: creditsTotal,
      compareTotal: null,
      count: 3,
      drill: null,
    },
    {
      id: "gross:total",
      requestId: "gross",
      metric: "expense.spending_gross",
      label: "Gross spend",
      unit: "currency_cents",
      missingPolicy: "zero",
      aggregation: "sum",
      role: "named",
      rank: 1,
      additive: true,
      countNoun: ["expense", "expenses"],
      semanticTone: null,
      breakdownKey: null,
      breakdownLabel: null,
      emoji: null,
      values: grossValues,
      compareValues: null,
      total: grossTotal,
      compareTotal: null,
      count: 3,
      drill: null,
    },
  ];

  const evaluatedFormulas = formulas.map((formula, idx) =>
    evaluatePlotFormula(formula, {
      bucketCount: 3,
      granularity: "month",
      series,
      deniedRequestIds: options?.deniedRequestIds,
      baseRank: series.length + idx,
    }),
  );

  return {
    dateFrom: "2030-01-01",
    dateTo: "2030-03-31",
    granularity: "month",
    compare: "none",
    compareRange: null,
    buckets: [
      {
        key: "2030-01",
        label: "Jan 2030",
        start: "2030-01-01",
        end: "2030-01-31",
        isPartial: false,
      },
      {
        key: "2030-02",
        label: "Feb 2030",
        start: "2030-02-01",
        end: "2030-02-28",
        isPartial: false,
      },
      {
        key: "2030-03",
        label: "Mar 2030",
        start: "2030-03-01",
        end: "2030-03-31",
        isPartial: true,
      },
    ],
    series,
    formulas: evaluatedFormulas,
    warnings: [],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FormulaWorkspace helpers", () => {
  it("authorizes and filters starters strictly against the provided metric catalog", () => {
    const financeStarters = filterAuthorizedPlotStarters({
      metrics: FINANCE_ONLY_METRICS,
      domain: "all",
    });
    expect(financeStarters.length).toBeGreaterThan(0);
    expect(financeStarters.every((s) => s.domain === "finance")).toBe(true);
    expect(financeStarters.some((s) => s.requiresHealthAccess)).toBe(false);

    const nonHealthStarters = filterAuthorizedPlotStarters({
      metrics: NON_HEALTH_METRICS,
      domain: "all",
    });
    expect(nonHealthStarters.some((s) => s.domain === "health")).toBe(false);
    expect(nonHealthStarters.some((s) => s.domain === "coaching")).toBe(false);
    expect(nonHealthStarters.some((s) => s.domain === "shipments")).toBe(true);
  });

  it("resolves formula dependencies by seriesId and falls back cleanly to requestId/breakdownKey", () => {
    const output = makeFinanceQueryOutput([REFUND_RATE_FORMULA]);
    const deps = output.formulas![0]!.formula.dependencies;
    expect(deps).toHaveLength(2);
    expect(resolveFormulaDependencySeries(deps[0]!, output.series)?.id).toBe(
      "credits:total",
    );
    expect(resolveFormulaDependencySeries(deps[1]!, output.series)?.id).toBe(
      "gross:total",
    );
  });
});

describe("FormulaWorkspace", () => {
  it("renders formula results from data.formulas with compact chart, table, and drills into both dependencies", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => (
      <span data-testid="mock-sparkline" />
    ));
    const onInspect = vi.fn();
    const data = makeFinanceQueryOutput([REFUND_RATE_FORMULA]);

    render(
      <FormulaWorkspace
        metrics={FINANCE_ONLY_METRICS}
        formulas={[REFUND_RATE_FORMULA]}
        data={data}
        onStarter={vi.fn()}
        onInspect={onInspect}
      />,
    );

    const card = screen.getByRole("article", {
      name: "Formula result: Refund rate",
    });
    expect(within(card).getByText("16%")).toBeTruthy();
    expect(within(card).getByText("Ratio of sums")).toBeTruthy();
    expect(within(card).getByTestId("mock-sparkline")).toBeTruthy();

    // Zero formula editor controls are rendered.
    expect(screen.queryByRole("button", { name: /New formula/i })).toBeNull();
    expect(
      within(card).queryByRole("button", { name: /Edit Refund rate/i }),
    ).toBeNull();
    expect(
      within(card).queryByRole("button", { name: /Copy Refund rate/i }),
    ).toBeNull();
    expect(
      within(card).queryByRole("button", { name: /Remove Refund rate/i }),
    ).toBeNull();

    // Whole-window drills into both Numerator and Denominator.
    fireEvent.click(
      within(card).getByRole("button", { name: "Inspect Numerator: Credits" }),
    );
    expect(onInspect).toHaveBeenLastCalledWith(data.series[0], null);

    fireEvent.click(
      within(card).getByRole("button", {
        name: "Inspect Denominator: Gross spend",
      }),
    );
    expect(onInspect).toHaveBeenLastCalledWith(data.series[1], null);

    // Per-bucket drills into both dependencies from the compact bucket table.
    fireEvent.click(
      within(card).getByRole("button", {
        name: "Inspect Numerator Credits for Feb 2030",
      }),
    );
    expect(onInspect).toHaveBeenLastCalledWith(data.series[0], 1);

    fireEvent.click(
      within(card).getByRole("button", {
        name: "Inspect Denominator Gross spend for Feb 2030",
      }),
    );
    expect(onInspect).toHaveBeenLastCalledWith(data.series[1], 1);

    // Pinning a bucket updates the dependency bar scope and passes that bucketIndex.
    fireEvent.click(within(card).getByRole("button", { name: "Jan 2030" }));
    expect(within(card).getByText("Inspect Jan 2030:")).toBeTruthy();
    fireEvent.click(
      within(card).getByRole("button", {
        name: "Inspect Denominator: Gross spend",
      }),
    );
    expect(onInspect).toHaveBeenLastCalledWith(data.series[1], 0);
  });

  it("surfaces partial and unavailable reason states without raw enum keys", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);

    // Partial: zero denominator in bucket 1.
    const partialData = makeFinanceQueryOutput([REFUND_RATE_FORMULA], {
      creditValues: [-100, -50, -50],
      grossValues: [1000, 0, 500],
    });
    const { rerender } = render(
      <FormulaWorkspace
        metrics={FINANCE_ONLY_METRICS}
        formulas={[REFUND_RATE_FORMULA]}
        data={partialData}
        onStarter={vi.fn()}
        onInspect={vi.fn()}
      />,
    );

    expect(screen.getAllByText("Partial").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Zero denominator").length).toBeGreaterThan(0);

    // Unavailable: denied dependency.
    const deniedData = makeFinanceQueryOutput([REFUND_RATE_FORMULA], {
      deniedRequestIds: new Map([
        ["credits", "Health or restricted access required."],
      ]),
    });
    rerender(
      <FormulaWorkspace
        metrics={FINANCE_ONLY_METRICS}
        formulas={[REFUND_RATE_FORMULA]}
        data={deniedData}
        onStarter={vi.fn()}
        onInspect={vi.fn()}
      />,
    );

    expect(screen.getAllByText("Access denied").length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Health or restricted access required/),
    ).toBeTruthy();
  });

  it("supports authorized starter selection without any formula editing or copy controls", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    const onStarter = vi.fn<(starter: PlotFormulaStarter) => void>();
    const data = makeFinanceQueryOutput([REFUND_RATE_FORMULA]);

    render(
      <FormulaWorkspace
        metrics={FINANCE_ONLY_METRICS}
        formulas={[REFUND_RATE_FORMULA]}
        data={data}
        onStarter={onStarter}
        onInspect={vi.fn()}
      />,
    );

    // Open Starters drawer: only finance starters appear (no Health/Coaching tabs).
    fireEvent.click(screen.getByRole("button", { name: /Starters \(/ }));
    const starterLibrary = screen.getByRole("region", {
      name: "Starter library",
    });
    expect(
      within(starterLibrary).queryByRole("tab", { name: /Health/ }),
    ).toBeNull();
    expect(
      within(starterLibrary).queryByRole("tab", { name: /Coaching/ }),
    ).toBeNull();
    expect(
      within(starterLibrary).getByRole("tab", { name: /Money/ }),
    ).toBeTruthy();

    // No "Edit a copy" or custom formula editor actions appear anywhere.
    expect(
      within(starterLibrary).queryByRole("button", { name: /Edit a copy/i }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /New formula/i })).toBeNull();
    expect(screen.queryByRole("region", { name: "Formula editor" })).toBeNull();

    // Select a starter -> calls onStarter.
    const refundStarterBtn = within(starterLibrary).getByRole("button", {
      name: /Refund rate/,
    });
    fireEvent.click(refundStarterBtn);
    expect(onStarter).toHaveBeenCalledTimes(1);
    expect(onStarter.mock.calls[0]![0].domain).toBe("finance");
  });
});
