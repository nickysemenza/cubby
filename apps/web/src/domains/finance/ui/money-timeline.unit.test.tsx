import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ContributionGapReview } from "./contribution-gap-summary";
import {
  buildMoneyTimelineBoundarySeries,
  MONEY_TIMELINE_BOUNDARY_TOKENS,
  MoneyTimeline,
  type MoneyMonth,
} from "./money-timeline";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

const SYNTHETIC_MONTHS: MoneyMonth[] = [
  {
    month: "2030-01",
    value: 1400,
    running: null,
    kind: "history",
    details: [{ key: "hist-1", label: "Recorded net spend", amount: 1400 }],
  },
  {
    month: "2030-02",
    value: 1600,
    running: null,
    kind: "history",
    statusLabel: "Incomplete · contains unpriced expenses",
    details: [{ key: "hist-2", label: "Recorded net spend", amount: 1600 }],
  },
  {
    month: "2030-03",
    value: 1800,
    running: 1800,
    kind: "forecast",
    details: [
      {
        key: "base",
        label: "Baseline",
        provenance: "Trailing 12-month mean",
        amount: 1800,
      },
    ],
  },
  {
    month: "2030-04",
    value: 2100,
    running: 3900,
    kind: "forecast",
    details: [
      {
        key: "base",
        label: "Baseline",
        provenance: "Trailing 12-month mean",
        amount: 2100,
      },
    ],
  },
];

describe("MoneyTimeline selection and keyboard navigation", () => {
  it("replaces the visible slider with direct keyboard and button navigation across history and forecast", () => {
    harness = createBrowserTestHarness();
    const openFirstHistory = vi.fn();
    const months = SYNTHETIC_MONTHS.map((m, i) =>
      i === 0 ? { ...m, primaryOpen: openFirstHistory } : m,
    );

    render(
      <MoneyTimeline
        months={months}
        projection={[]}
        boundaryIndex={2}
        boundaryLabel="Forecast →"
        defaultIndex={2}
      />,
      { wrapper: harness.wrapper },
    );

    // No visible range slider scrubber.
    expect(screen.queryByRole("slider")).toBeNull();

    // Starts at forecast boundary (Mar 2030) with boundary summary visible.
    expect(screen.getByText("History (2M) | Forecast (2M)")).toBeVisible();
    expect(screen.getByText("Forecast")).toBeVisible();

    // Previous button steps back into recorded history (Feb 2030) and shows status.
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByText("Recorded")).toBeVisible();
    expect(
      screen.getByText("Incomplete · contains unpriced expenses"),
    ).toBeVisible();

    // Keyboard navigation: Home jumps to first history month, Enter opens records.
    const timeline = screen.getByRole("toolbar");
    fireEvent.keyDown(timeline, { key: "Home" });
    fireEvent.keyDown(timeline, { key: "Enter" });
    expect(openFirstHistory).toHaveBeenCalledTimes(1);

    // Escape releases the pinned selection back to the default forecast month.
    fireEvent.keyDown(timeline, { key: "Escape" });
    expect(screen.getByText("Forecast")).toBeVisible();
  });

  it("uses defined surface and hairline tokens with translucent forecast shading", () => {
    expect(MONEY_TIMELINE_BOUNDARY_TOKENS.border).toBe(
      "var(--hairline-strong)",
    );
    expect(MONEY_TIMELINE_BOUNDARY_TOKENS.shade).toBe("var(--muted)");
    expect(MONEY_TIMELINE_BOUNDARY_TOKENS.label).toBe(
      "var(--muted-foreground)",
    );

    const series = buildMoneyTimelineBoundarySeries({
      visibleBoundary: 2,
      lastVisibleIndex: 5,
      boundaryLabel: "Forecast →",
      borderColor: "rgb(205, 214, 202)",
      labelColor: "rgb(97, 105, 95)",
      shadeColor: "rgb(241, 243, 238)",
    });

    expect(series).toHaveLength(2);
    expect(series[0]?.markLine.lineStyle.color).toBe("rgb(205, 214, 202)");
    expect(series[0]?.markArea?.itemStyle).toEqual({
      color: "rgb(241, 243, 238)",
      opacity: 0.45,
    });
    expect(series[0]?.markArea?.data).toEqual([[{ xAxis: 2 }, { xAxis: 5 }]]);
    expect(series[1]?.markArea).toBeUndefined();
  });
});

describe("ContributionGapReview grouped reconciliation", () => {
  it("groups records by reason and toggles expandable details", () => {
    harness = createBrowserTestHarness();
    render(
      <ContributionGapReview
        gaps={[
          {
            code: "missing_funders",
            amount: 42.5,
            targetIds: [testShortcode("expense", "EXP-2A3B")],
          },
          {
            code: "missing_funders",
            amount: 17.5,
            targetIds: [testShortcode("expense", "EXP-4C5D")],
          },
          {
            code: "beneficiary_assumed_household",
            amount: 300,
            count: 5,
            targetIds: [],
          },
        ]}
        since="2030-01-01"
        asOf="2030-03-31"
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("No original funder recorded")).toBeVisible();
    expect(screen.getByText("$60.00")).toBeVisible();
    expect(screen.getByText("2 expenses")).toBeVisible();
    expect(
      screen.getByText("Consumption assumed to be the household's"),
    ).toBeVisible();

    // First actionable group starts expanded; clicking Hide records collapses it.
    const toggleButton = screen.getByRole("button", { name: "Hide records" });
    fireEvent.click(toggleButton);
    expect(screen.getByRole("button", { name: "Records" })).toBeVisible();
  });
});
