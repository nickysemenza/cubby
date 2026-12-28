import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type {
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import { resolveSeriesStyles } from "./plot-options";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";
import { PlotRelationshipView } from "./plot-relationship";

describe("PlotRelationshipView UI", () => {
  it("reports dollar-scaled slope when X is cents and provides a keyboard-accessible pair inspector", () => {
    const xSeries: PlotSeriesOut = makeSeries({
      id: "spend",
      requestId: "r0",
      metric: "expense.spending_net",
      label: "Spend",
      unit: "currency_cents",
      breakdownKey: null,
      values: [100, 200, 300],
      total: 600,
    });
    const ySeries: PlotSeriesOut = makeSeries({
      id: "meals",
      requestId: "r1",
      metric: "meal.count",
      label: "Meals",
      unit: "count",
      breakdownKey: null,
      values: [1, 2, 3],
      total: 6,
    });
    const baseData = makePlotData([xSeries, ySeries]);
    const data: PlotQueryOutput = {
      ...baseData,
      dateTo: "2030-03-31",
      buckets: baseData.buckets.map((b) => ({ ...b, isPartial: false })),
    };
    const styles = resolveSeriesStyles([xSeries, ySeries], TEST_CHART_TOKENS);
    const onInspectPair = vi.fn();

    render(
      <PlotRelationshipView
        data={data}
        plotted={[xSeries, ySeries]}
        tokens={TEST_CHART_TOKENS}
        styles={styles}
        onInspectPair={onInspectPair}
      />,
    );

    // Finding #4: 100/200/300 cents vs 1/2/3 count -> +1 count per $ (not 0.01)
    expect(screen.getByText("+1 count per $")).toBeTruthy();

    // Finding #12: keyboard-accessible paired observations list
    const pairList = screen.getByRole("region", {
      name: "Paired observations list",
    });
    const firstPairBtn = within(pairList).getByRole("button", {
      name: "2030-01",
    });
    const secondPairBtn = within(pairList).getByRole("button", {
      name: "2030-02",
    });

    // ArrowDown moves keyboard focus to the next pair button
    firstPairBtn.focus();
    fireEvent.keyDown(firstPairBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(secondPairBtn);

    // Activating the button selects the pair and reveals the inspector
    fireEvent.click(secondPairBtn);
    expect(secondPairBtn.getAttribute("aria-pressed")).toBe("true");

    const inspector = screen.getByRole("region", {
      name: "Selected paired observation",
    });
    expect(within(inspector).getByText("$2")).toBeTruthy();

    fireEvent.click(
      within(inspector).getByRole("button", {
        name: "Open both observations",
      }),
    );
    expect(onInspectPair).toHaveBeenCalledTimes(1);
    expect(onInspectPair.mock.calls[0]?.[0]).toMatchObject({
      xBucketIndex: 1,
      yBucketIndex: 1,
    });

    fireEvent.click(within(inspector).getByRole("button", { name: "Clear" }));
    expect(
      screen.queryByRole("region", { name: "Selected paired observation" }),
    ).toBeNull();
  });

  it("blocks cross-member pairing and enables individual health/coaching evidence buttons when members match", () => {
    const memberA = "LPY-2222" as LedgerPartyShortcode;
    const memberB = "LPY-3333" as LedgerPartyShortcode;
    const sleepSeries: PlotSeriesOut = makeSeries({
      id: "sleep",
      requestId: "s0",
      metric: "health.sleep_duration",
      label: "Sleep duration",
      unit: "hours",
      breakdownKey: null,
      values: [7, 7.5, 8],
      total: 22.5,
      drill: null,
    });
    const weightSeries: PlotSeriesOut = makeSeries({
      id: "weight",
      requestId: "s1",
      metric: "coaching.scale_weight",
      label: "Scale weight",
      unit: "pounds",
      breakdownKey: null,
      values: [170, 169.5, 169],
      total: 508.5,
      drill: null,
    });
    const baseData = makePlotData([sleepSeries, weightSeries]);
    const data: PlotQueryOutput = {
      ...baseData,
      granularity: "day",
      dateFrom: "2030-01-01",
      dateTo: "2030-01-03",
      buckets: [
        {
          key: "2030-01-01",
          label: "Jan 1",
          start: "2030-01-01",
          end: "2030-01-01",
          isPartial: false,
        },
        {
          key: "2030-01-02",
          label: "Jan 2",
          start: "2030-01-02",
          end: "2030-01-02",
          isPartial: false,
        },
        {
          key: "2030-01-03",
          label: "Jan 3",
          start: "2030-01-03",
          end: "2030-01-03",
          isPartial: false,
        },
      ],
    };
    const styles = resolveSeriesStyles(
      [sleepSeries, weightSeries],
      TEST_CHART_TOKENS,
    );
    const mismatchedRequests: PlotSeriesRequest[] = [
      {
        seriesKey: "s0",
        metric: "health.sleep_duration",
        filters: { member: memberA },
      },
      {
        seriesKey: "s1",
        metric: "coaching.scale_weight",
        filters: { member: memberB },
      },
    ];

    const chooseMember = vi.fn();
    const change = vi.fn();
    const { rerender } = render(
      <PlotRelationshipView
        onChange={change}
        data={data}
        plotted={[sleepSeries, weightSeries]}
        tokens={TEST_CHART_TOKENS}
        styles={styles}
        context={{
          requests: mismatchedRequests,
          onChooseMember: chooseMember,
          memberLabels: { [memberA]: "Alex", [memberB]: "Blake" },
        }}
      />,
    );

    expect(screen.getByText("Mismatched member scope")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Pair member"));
    fireEvent.click(screen.getByText("Alex"));
    expect(chooseMember).toHaveBeenCalledWith(memberA, ["s0", "s1"]);
    expect(
      screen.queryByRole("region", { name: "Paired observations list" }),
    ).toBeNull();

    // Matching members unblock pairing and allow opening both health and coaching observations
    const onInspectSeries = vi.fn();
    const matchedRequests: PlotSeriesRequest[] = [
      {
        seriesKey: "s0",
        metric: "health.sleep_duration",
        filters: { member: memberA },
      },
      {
        seriesKey: "s1",
        metric: "coaching.scale_weight",
        filters: { member: memberA },
      },
    ];
    rerender(
      <PlotRelationshipView
        key="matched"
        value={{ lag: -1 }}
        onChange={change}
        data={data}
        plotted={[sleepSeries, weightSeries]}
        tokens={TEST_CHART_TOKENS}
        styles={styles}
        context={{
          requests: matchedRequests,
          memberLabels: { [memberA]: "Alex" },
        }}
        onInspectSeries={onInspectSeries}
      />,
    );
    fireEvent.click(screen.getByText("Wake date"));
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ lag: 0 }));
    fireEvent.click(screen.getByLabelText("Swap X and Y series"));
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        lag: 1,
        xSeriesId: weightSeries.id,
        ySeriesId: sleepSeries.id,
      }),
    );

    const pairList = screen.getByRole("region", {
      name: "Paired observations list",
    });
    fireEvent.click(
      within(pairList).getByRole("button", { name: "Jan 2 → Jan 1" }),
    );
    const inspector = screen.getByRole("region", {
      name: "Selected paired observation",
    });
    fireEvent.click(
      within(inspector).getByRole("button", { name: "Open Sleep duration" }),
    );
    fireEvent.click(
      within(inspector).getByRole("button", { name: "Open Scale weight" }),
    );
    expect(onInspectSeries).toHaveBeenCalledTimes(2);
  });
});
