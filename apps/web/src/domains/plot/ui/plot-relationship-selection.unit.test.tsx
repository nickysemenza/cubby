import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import { resolveSeriesStyles } from "./plot-options";
import { bucket, data, series } from "./plot-readout.fixtures";
import { PlotRelationshipView } from "./plot-relationship";

it("keeps the inspected dates when earlier observations are added", () => {
  const observations = [
    series({ id: "spend", label: "Spend", values: [200, 300] }),
    series({
      id: "meals",
      label: "Meals",
      metric: "meal.count",
      values: [2, 3],
    }),
  ];
  const template = data(observations);
  const february = bucket("2030-02", "2030-02-01", "2030-02-28");
  const march = bucket("2030-03", "2030-03-01", "2030-03-31");
  const january = bucket("2030-01", "2030-01-01", "2030-01-31");
  const inspect = vi.fn();
  const renderReport = (withJanuary: boolean) => {
    const plotted = withJanuary
      ? observations.map((row, i) => ({
          ...row,
          values: [i === 0 ? 100 : 1, ...row.values],
        }))
      : observations;
    return (
      <PlotRelationshipView
        data={{
          ...template,
          dateTo: march.end,
          buckets: withJanuary ? [january, february, march] : [february, march],
          series: plotted,
        }}
        plotted={plotted}
        tokens={TEST_CHART_TOKENS}
        styles={resolveSeriesStyles(plotted, TEST_CHART_TOKENS)}
        onInspectPair={inspect}
      />
    );
  };
  const { rerender } = render(renderReport(false));
  const list = screen.getByRole("region", { name: "Paired observations list" });
  fireEvent.click(within(list).getByRole("button", { name: "2030-03" }));
  rerender(renderReport(true));
  const inspector = screen.getByRole("region", {
    name: "Selected paired observation",
  });
  fireEvent.click(
    within(inspector).getByRole("button", { name: "Open both observations" }),
  );
  expect(inspect).toHaveBeenCalledWith(
    expect.objectContaining({
      xBucket: march,
      yBucket: march,
      xBucketIndex: 2,
      yBucketIndex: 2,
    }),
  );
});
