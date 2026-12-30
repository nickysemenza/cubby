import {
  PLOT_METRICS,
  evaluatePlotFormula,
  type PlotFormulaRequest,
  type PlotFormulaStarter,
  type PlotMetricDescriptor,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as echart from "~/ui/data-ink/echarts";

import { filterAuthorizedPlotStarters } from "./formula-starters-panel";
import {
  FormulaWorkspace,
  buildFormulaSeriesDescriptors,
  createUniqueFormulaId,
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

const BASE_SERIES_REQUESTS: PlotSeriesRequest[] = [
  { seriesKey: "credits", metric: "expense.spending_credits" },
  { seriesKey: "gross", metric: "expense.spending_gross" },
];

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

  it("flags unauthorized series in buildFormulaSeriesDescriptors", () => {
    const { descriptors, deniedRequestIds } = buildFormulaSeriesDescriptors(
      [
        { seriesKey: "gross", metric: "expense.spending_gross" },
        { seriesKey: "sleep", metric: "health.sleep_duration" },
      ],
      FINANCE_ONLY_METRICS,
    );
    expect(deniedRequestIds.has("sleep")).toBe(true);
    expect(deniedRequestIds.has("gross")).toBe(false);
    expect(descriptors.find((d) => d.requestId === "sleep")?.authorized).toBe(
      false,
    );
    expect(descriptors.find((d) => d.requestId === "gross")?.authorized).toBe(
      true,
    );
  });

  it("creates unique formula IDs without colliding with series keys or existing formulas", () => {
    const used = new Set(["gross", "refund-rate", "refund-rate-copy"]);
    expect(createUniqueFormulaId("gross", used)).toBe("gross-2");
    expect(createUniqueFormulaId("refund-rate-copy", used)).toBe(
      "refund-rate-copy-2",
    );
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
        series={BASE_SERIES_REQUESTS}
        formulas={[REFUND_RATE_FORMULA]}
        data={data}
        granularity="month"
        onStarter={vi.fn()}
        onChange={vi.fn()}
        onInspect={onInspect}
      />,
    );

    const card = screen.getByRole("article", {
      name: "Formula result: Refund rate",
    });
    expect(within(card).getByText("16%")).toBeTruthy();
    expect(within(card).getByText("Ratio of sums")).toBeTruthy();
    expect(within(card).getByTestId("mock-sparkline")).toBeTruthy();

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
        series={BASE_SERIES_REQUESTS}
        formulas={[REFUND_RATE_FORMULA]}
        data={partialData}
        granularity="month"
        onStarter={vi.fn()}
        onChange={vi.fn()}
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
        series={BASE_SERIES_REQUESTS}
        formulas={[REFUND_RATE_FORMULA]}
        data={deniedData}
        granularity="month"
        onStarter={vi.fn()}
        onChange={vi.fn()}
        onInspect={vi.fn()}
      />,
    );

    expect(screen.getAllByText("Access denied").length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Health or restricted access required/),
    ).toBeTruthy();
  });

  it("supports starter selection, edit a copy, and formula edit/copy/remove callbacks", () => {
    vi.spyOn(echart, "EChart").mockImplementation(() => <span />);
    const onStarter = vi.fn<(starter: PlotFormulaStarter) => void>();
    const onChange = vi.fn<(formulas: PlotFormulaRequest[]) => void>();
    const data = makeFinanceQueryOutput([REFUND_RATE_FORMULA]);

    render(
      <FormulaWorkspace
        metrics={FINANCE_ONLY_METRICS}
        series={BASE_SERIES_REQUESTS}
        formulas={[REFUND_RATE_FORMULA]}
        data={data}
        granularity="month"
        onStarter={onStarter}
        onChange={onChange}
        onInspect={vi.fn()}
      />,
    );

    // Copy active formula -> onChange receives original + unique clone.
    fireEvent.click(screen.getByRole("button", { name: "Copy Refund rate" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    const afterCopy = onChange.mock.calls[0]![0];
    expect(afterCopy).toHaveLength(2);
    expect(afterCopy[1]!.id).toBe("refund-rate-copy");
    expect(afterCopy[1]!.label).toBe("Refund rate (copy)");

    // Edit active formula -> updates label and calls onChange replacing in place.
    fireEvent.click(screen.getByRole("button", { name: "Edit Refund rate" }));
    const nameInput = screen.getByLabelText("Formula name");
    fireEvent.change(nameInput, { target: { value: "Return rate" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply formula" }));
    expect(onChange).toHaveBeenCalledTimes(2);
    const afterEdit = onChange.mock.calls[1]![0];
    expect(afterEdit).toHaveLength(1);
    expect(afterEdit[0]!.id).toBe("refund-rate");
    expect(afterEdit[0]!.label).toBe("Return rate");

    // Remove active formula -> calls onChange with empty list.
    fireEvent.click(screen.getByRole("button", { name: "Remove Refund rate" }));
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange.mock.calls[2]![0]).toEqual([]);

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

    // Select a starter -> calls onStarter.
    const refundStarterBtn = within(starterLibrary).getByRole("button", {
      name: /Refund rate/,
    });
    fireEvent.click(refundStarterBtn);
    expect(onStarter).toHaveBeenCalledTimes(1);
    expect(onStarter.mock.calls[0]![0].domain).toBe("finance");

    // Re-open Starters and click "Edit a copy" on a formula starter -> loads starter & opens editor with copy.
    fireEvent.click(screen.getByRole("button", { name: /Starters \(/ }));
    const libraryAgain = screen.getByRole("region", {
      name: "Starter library",
    });
    const refundItem = within(libraryAgain)
      .getByRole("button", { name: /Refund rate/ })
      .closest("li")!;
    fireEvent.click(
      within(refundItem).getByRole("button", { name: "Edit a copy" }),
    );
    expect(onStarter).toHaveBeenCalledTimes(2);
    const editor = screen.getByRole("region", { name: "Formula editor" });
    expect(
      within(editor).getByLabelText<HTMLInputElement>("Formula name").value,
    ).toContain("(copy)");
    const configure = within(editor).getByRole("button", {
      name: /Configure .*sums/,
    });
    configure.focus();
    expect(configure).toHaveFocus();
    fireEvent.click(configure);
    expect(configure).toHaveAttribute("aria-pressed", "true");
  });
});
