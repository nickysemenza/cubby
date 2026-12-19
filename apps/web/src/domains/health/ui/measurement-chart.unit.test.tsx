import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import * as echart from "~/ui/data-ink/echarts";

import { MeasurementChart } from "./measurement-chart";

interface LineSeriesLike {
  type?: string;
  smooth?: number | boolean;
  connectNulls?: boolean;
  showSymbol?: boolean;
  showAllSymbol?: boolean;
  symbol?: string;
  data?: Array<number | null>;
  markPoint?: { data: unknown[] };
}

function getLatestLineSeries(spy: ReturnType<typeof vi.spyOn>): LineSeriesLike {
  const lastCall = spy.mock.calls.at(-1)?.[0] as
    | { option?: { series?: LineSeriesLike[] } }
    | undefined;
  const line = lastCall?.option?.series?.find((s) => s.type === "line");
  if (!line) throw new Error("Expected a line series in MeasurementChart");
  return line;
}

describe("MeasurementChart", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses straight segments and hover-only markers on dense 90-day series", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const member = testShortcode("ledgerParty", "LPY-M101");
    const today = householdLocalDate();
    const densePoints = Array.from({ length: 90 }, (_, i) => ({
      day: shiftPlainDate(today, i - 89),
      value: 70 + (i % 5) * 0.2,
    }));

    client.setQueryData(
      health.series.queryKey({ type: "resting_heart_rate", member, days: 30 }),
      {
        label: "Resting HR",
        unit: "bpm",
        points: densePoints.slice(-30),
      },
    );
    client.setQueryData(
      health.series.queryKey({ type: "resting_heart_rate", member, days: 90 }),
      {
        label: "Resting HR",
        unit: "bpm",
        points: densePoints,
      },
    );

    const chartSpy = vi.spyOn(echart, "EChart");
    const view = render(
      <QueryClientProvider client={client}>
        <MeasurementChart type="resting_heart_rate" member={member} active />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "90 days" }));

    const line = getLatestLineSeries(chartSpy);
    expect(line.smooth).toBe(0);
    expect(line.connectNulls).toBe(false);
    expect(line.showSymbol).toBe(false);
    expect(line.showAllSymbol).toBeUndefined();
    expect(line.symbol).toBe("circle");
    expect(line.data).toHaveLength(90);
    expect(line.data?.every((entry) => typeof entry === "number")).toBe(true);

    view.unmount();
    client.clear();
  });

  it("shows permanent markers only on isolated readings (including gap-surrounded points)", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const member = testShortcode("ledgerParty", "LPY-M102");
    const today = householdLocalDate();
    // 7-day window indices 0..6:
    // 0: isolated start (next is null) -> marker
    // 1: null (gap)
    // 2, 3: contiguous pair -> no permanent markers
    // 4: null (gap)
    // 5: isolated between gaps -> marker
    // 6: null (gap)
    const sparsePoints = [
      { day: shiftPlainDate(today, -6), value: 62 },
      { day: shiftPlainDate(today, -4), value: 64 },
      { day: shiftPlainDate(today, -3), value: 65 },
      { day: shiftPlainDate(today, -1), value: 61 },
    ];

    client.setQueryData(
      health.series.queryKey({ type: "resting_heart_rate", member, days: 30 }),
      {
        label: "Resting HR",
        unit: "bpm",
        points: sparsePoints,
      },
    );
    client.setQueryData(
      health.series.queryKey({ type: "resting_heart_rate", member, days: 7 }),
      {
        label: "Resting HR",
        unit: "bpm",
        points: sparsePoints,
      },
    );

    const chartSpy = vi.spyOn(echart, "EChart");
    const view = render(
      <QueryClientProvider client={client}>
        <MeasurementChart type="resting_heart_rate" member={member} active />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "7 days" }));

    const line = getLatestLineSeries(chartSpy);
    expect(line.showSymbol).toBe(false);
    expect(line.smooth).toBe(0);
    expect(line.data).toEqual([62, null, 64, 65, null, 61, null]);
    expect(line.markPoint?.data).toMatchObject([
      { coord: [0, 62], symbol: "circle" },
      { coord: [5, 61], symbol: "circle" },
    ]);

    view.unmount();
    client.clear();
  });

  it("memoizes chart option across rerenders and includes measurement label in ariaLabel", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const member = testShortcode("ledgerParty", "LPY-M103");
    const today = householdLocalDate();
    client.setQueryData(
      health.series.queryKey({ type: "resting_heart_rate", member, days: 30 }),
      {
        label: "Resting HR",
        unit: "bpm",
        points: [{ day: today, value: 60 }],
      },
    );

    const chartSpy = vi.spyOn(echart, "EChart");
    const view = render(
      <QueryClientProvider client={client}>
        <MeasurementChart type="resting_heart_rate" member={member} active />
      </QueryClientProvider>,
    );
    const firstCall = chartSpy.mock.calls.at(-1)?.[0] as
      | { option?: unknown; ariaLabel?: string }
      | undefined;

    view.rerender(
      <QueryClientProvider client={client}>
        <MeasurementChart type="resting_heart_rate" member={member} active />
      </QueryClientProvider>,
    );
    const secondCall = chartSpy.mock.calls.at(-1)?.[0] as
      | { option?: unknown; ariaLabel?: string }
      | undefined;

    expect(firstCall?.ariaLabel).toBe("Resting HR daily measurements");
    expect(secondCall?.option).toBe(firstCall?.option);

    view.unmount();
    client.clear();
  });
});
