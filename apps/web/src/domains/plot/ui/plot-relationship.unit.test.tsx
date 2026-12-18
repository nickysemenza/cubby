import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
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
      metric: "finance.spending",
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
});
