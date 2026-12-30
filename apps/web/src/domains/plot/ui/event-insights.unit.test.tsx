import type {
  PlotBucket,
  PlotEventsOutput,
  PlotQueryOutput,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EventBands, EventWellness } from "./event-insights";
import { wellnessQueryWindow } from "./event-wellness";

const outId = (code: string) => testShortcode("outing", code);
const memberId = testShortcode("ledgerParty", "member-2");

function makeDailyBuckets(fromDay: number, toDay: number): PlotBucket[] {
  const buckets: PlotBucket[] = [];
  for (let d = fromDay; d <= toDay; d++) {
    const day = String(d).padStart(2, "0");
    const date = `2030-06-${day}`;
    buckets.push({
      key: date,
      label: `Jun ${d}`,
      start: date,
      end: date,
      isPartial: false,
    });
  }
  return buckets;
}

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

describe("EventBands", () => {
  it("renders interactive clustered bands with keyboard navigation and typed outing links", () => {
    const buckets = makeDailyBuckets(1, 20);
    const data: PlotEventsOutput = {
      events: [
        {
          outingId: outId("001"),
          name: "Harbor Festival",
          kind: "festival",
          start: "2030-06-03",
          end: "2030-06-05",
          attendedSetDates: ["2030-06-03", "2030-06-05"],
        },
        {
          outingId: outId("002"),
          name: "Opening Night",
          kind: "concert",
          start: "2030-06-04",
          end: "2030-06-04",
          attendedSetDates: ["2030-06-04"],
        },
        {
          outingId: outId("003"),
          name: "Solo Encore",
          kind: "concert",
          start: "2030-06-18",
          end: "2030-06-18",
          attendedSetDates: [],
        },
      ],
    };

    render(<EventBands data={data} buckets={buckets} />, {
      wrapper: harness.wrapper,
    });

    const toolbar = screen.getByRole("toolbar", { name: "Outing event bands" });
    const buttons = toolbar.querySelectorAll("button");
    expect(buttons).toHaveLength(2);

    // Clicking the clustered band reveals typed outing links for both records.
    fireEvent.click(buttons[0]!);
    expect(
      screen.getByRole("link", { name: /Harbor Festival/ }),
    ).toHaveAttribute("href", `/outings/${outId("001")}`);
    expect(screen.getByRole("link", { name: /Opening Night/ })).toHaveAttribute(
      "href",
      `/outings/${outId("002")}`,
    );
    expect(screen.getByText(/2 confirmed set days of 3/)).toBeInTheDocument();

    // Keyboard navigation moves between cluster buttons and Escape closes details.
    buttons[0]!.focus();
    fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1]!, { key: "Escape" });
    expect(
      screen.queryByRole("button", { name: "Close event details" }),
    ).not.toBeInTheDocument();

    // "List all" exposes all outings in reading order without interacting with the strip.
    fireEvent.click(screen.getByRole("button", { name: "List all" }));
    expect(screen.getByRole("link", { name: /Solo Encore/ })).toHaveAttribute(
      "href",
      `/outings/${outId("003")}`,
    );
  });

  it("renders nothing when there are no visible events", () => {
    const { container } = render(
      <EventBands data={{ events: [] }} buckets={makeDailyBuckets(1, 5)} />,
      { wrapper: harness.wrapper },
    );
    expect(container.firstChild).toBeNull();
  });
});

describe("EventWellness", () => {
  it("renders Sleep after concerts from a single seeded daily plot.query without dispatching extra requests", () => {
    const dispatched: string[] = [];
    const restoreDispatch = overrideOperationDispatch(async (operationId) => {
      dispatched.push(operationId);
      throw new Error(`Unexpected operation dispatch: ${operationId}`);
    });
    try {
      const dateFrom = "2030-06-01";
      const dateTo = "2030-06-15";
      const window = wellnessQueryWindow(
        "sleep-after-concerts",
        dateFrom,
        dateTo,
      );
      const buckets = makeDailyBuckets(1, 16);
      const sleepValues = buckets.map((b) => {
        if (b.start === "2030-06-08") return 6.0; // wake after Fri Jun 7 concert
        if (b.start === "2030-06-01") return 8.0; // non-event Sat wake baseline
        if (b.start === "2030-06-15") return 8.0; // non-event Sat wake baseline
        return null;
      });

      const queryResult: PlotQueryOutput = {
        dateFrom: window.dateFrom,
        dateTo: window.dateTo,
        granularity: "day",
        compare: "none",
        compareRange: null,
        buckets,
        series: [
          {
            id: "s0",
            requestId: "r0",
            metric: "health.sleep_duration",
            label: "Sleep",
            unit: "hours",
            missingPolicy: "gap",
            aggregation: "avg",
            additive: false,
            role: "named",
            rank: 0,
            countNoun: ["night", "nights"],
            semanticTone: null,
            breakdownKey: null,
            breakdownLabel: null,
            emoji: null,
            values: sleepValues,
            compareValues: null,
            total: 7.33,
            compareTotal: null,
            count: 3,
            drill: null,
          },
        ],
        warnings: [],
      };

      const opts = plot.query.queryOptions({
        dateFrom: window.dateFrom,
        dateTo: window.dateTo,
        granularity: "day",
        compare: "none",
        series: [
          { metric: "health.sleep_duration", filters: { member: memberId } },
        ],
      });
      harness.queryClient.setQueryDefaults(opts.queryKey, {
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
      });
      harness.queryClient.setQueryData(opts.queryKey, queryResult);

      const events: PlotEventsOutput = {
        events: [
          {
            outingId: outId("401"),
            name: "Friday Hall Show",
            kind: "concert",
            start: "2030-06-07",
            end: "2030-06-07",
            attendedSetDates: ["2030-06-07"],
          },
        ],
      };

      render(
        <EventWellness
          data={events}
          report="sleep-after-concerts"
          member={memberId}
          dateFrom={dateFrom}
          dateTo={dateTo}
        />,
        { wrapper: harness.wrapper },
      );

      expect(screen.getByText("Sleep after concerts")).toBeInTheDocument();
      expect(
        screen.getByText(/6h average sleep after concerts \(−2h vs matched/),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: /Friday Hall Show/ }),
      ).toHaveAttribute("href", `/outings/${outId("401")}`);
      expect(dispatched).toEqual([]);
    } finally {
      restoreDispatch();
    }
  });

  it("renders Festival activity with partial attendance and aligned pre/post windows", () => {
    const dateFrom = "2030-06-05";
    const dateTo = "2030-06-20";
    const window = wellnessQueryWindow("festival-activity", dateFrom, dateTo);
    const buckets = makeDailyBuckets(2, 24);
    const seriesFor = (
      id: string,
      metric: "health.steps" | "health.active_energy" | "health.sleep_duration",
      unit: "steps" | "kcal" | "hours",
      byDate: Record<string, number>,
    ): PlotQueryOutput["series"][number] => ({
      id,
      requestId: id,
      metric,
      label: id,
      unit,
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      role: "named",
      rank: 0,
      countNoun: ["day", "days"],
      semanticTone: null,
      breakdownKey: null,
      breakdownLabel: null,
      emoji: null,
      values: buckets.map((b) => byDate[b.start] ?? null),
      compareValues: null,
      total: null,
      compareTotal: null,
      count: Object.keys(byDate).length,
      drill: null,
    });

    const queryResult: PlotQueryOutput = {
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      granularity: "day",
      compare: "none",
      compareRange: null,
      buckets,
      series: [
        seriesFor("s0", "health.steps", "steps", {
          "2030-06-09": 9000, // Pre -1
          "2030-06-10": 21000, // Day 1 (confirmed)
          "2030-06-13": 7000, // Post +1
        }),
        seriesFor("s1", "health.active_energy", "kcal", {
          "2030-06-09": 450,
          "2030-06-10": 1150,
          "2030-06-13": 350,
        }),
        seriesFor("s2", "health.sleep_duration", "hours", {
          "2030-06-10": 8.0, // wake after Pre -1
          "2030-06-11": 6.0, // wake after Day 1
          "2030-06-14": 8.5, // wake after Post +1
        }),
      ],
      warnings: [],
    };

    const opts = plot.query.queryOptions({
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      granularity: "day",
      compare: "none",
      series: [
        { metric: "health.steps", filters: { member: memberId } },
        { metric: "health.active_energy", filters: { member: memberId } },
        { metric: "health.sleep_duration", filters: { member: memberId } },
      ],
    });
    harness.queryClient.setQueryDefaults(opts.queryKey, {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnMount: false,
    });
    harness.queryClient.setQueryData(opts.queryKey, queryResult);

    const events: PlotEventsOutput = {
      events: [
        {
          outingId: outId("501"),
          name: "Valley Sound Fest",
          kind: "festival",
          start: "2030-06-10",
          end: "2030-06-12",
          attendedSetDates: ["2030-06-10"],
        },
      ],
    };

    render(
      <EventWellness
        data={events}
        report="festival-activity"
        member={memberId}
        dateFrom={dateFrom}
        dateTo={dateTo}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Festival activity")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Valley Sound Fest/ }),
    ).toHaveAttribute("href", `/outings/${outId("501")}`);
    expect(screen.getByText("Partial 1/3d")).toBeInTheDocument();
    expect(screen.getByText("+12,000 steps vs pre · 1/1d")).toBeInTheDocument();
    const comparisonTable = screen.getByRole("table", {
      name: "Pre, festival, and post activity comparison",
    });
    expect(
      within(comparisonTable).getByText("21,000 steps"),
    ).toBeInTheDocument();
  });

  it("shows an empty-window notice without querying when no matching outings exist", () => {
    const dispatched: string[] = [];
    const restoreDispatch = overrideOperationDispatch(async (operationId) => {
      dispatched.push(operationId);
      throw new Error(`Unexpected operation dispatch: ${operationId}`);
    });
    try {
      render(
        <EventWellness
          data={{ events: [] }}
          report="sleep-after-concerts"
          dateFrom="2030-06-01"
          dateTo="2030-06-30"
        />,
        { wrapper: harness.wrapper },
      );
      expect(
        screen.getByText(/No attended concerts overlap/),
      ).toBeInTheDocument();
      expect(dispatched).toEqual([]);
    } finally {
      restoreDispatch();
    }
  });
});
