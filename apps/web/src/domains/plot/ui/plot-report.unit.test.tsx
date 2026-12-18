import type {
  PlotOutingsInput,
  PlotOutingsOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import type { ExploreHighlight, ExploreReportFilter } from "./explore-state";
import { PlotReport } from "./plot-report";
import type { PlotReportState } from "./plot-report-state";

const MEMBER_ALEX = testShortcode("ledgerParty", "alex");
const MEMBER_SAM = testShortcode("ledgerParty", "sam");
const OUTING_SHOW = testShortcode("outing", "club-night");
const VENDOR_SHIP = testShortcode("vendor", "carrier");

const SYNTHETIC_HOW_CALCULATED = {
  formula: "Synthetic test formula",
  source: "Synthetic source",
  dateBasis: "2025-01-01 to 2025-12-31",
  exclusions: [],
};

function makeSyntheticSeries(): PlotSeriesOut {
  return {
    id: "s0",
    seriesKey: "s0",
    metric: "expense.total",
    label: "Synthetic series",
    unit: "currency",
    aggregation: "sum",
    breakdownKey: null,
    role: "primary",
    values: [100],
    rollup: 100,
  } as PlotSeriesOut;
}

describe("PlotReport host", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;

  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });

  afterEach(() => {
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
    vi.unstubAllGlobals();
  });

  it("owns a single URL-backed Rating basis and Sort by control for Our taste and surfaces linked highlights", async () => {
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    const Wrapper = harness.routerWrapper;
    const seenInputs: PlotOutingsInput[] = [];
    restoreDispatch = overrideOperationDispatch(async (name, input) => {
      if (name === "plot.outings") {
        seenInputs.push(input as PlotOutingsInput);
        const output: PlotOutingsOutput = {
          report: "our_taste",
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          member: null,
          members: [
            { id: MEMBER_ALEX, name: "Alex" },
            { id: MEMBER_SAM, name: "Sam" },
          ],
          warnings: [],
          ourTaste: {
            memberA: { id: MEMBER_ALEX, name: "Alex" },
            memberB: { id: MEMBER_SAM, name: "Sam" },
            sort: "gap",
            overlap: {
              sharedSetsCount: 1,
              sharedDirectRatingsCount: 1,
              sharedRankedSetsCount: 1,
              meanDirectGap: 2.0,
              meanFittedGap: 0.5,
              consensusPoolCount: 1,
              consensusSufficientCount: 1,
              memberAEvidence: {
                activeComparisonsCount: 4,
                directRatingsCount: 1,
              },
              memberBEvidence: {
                activeComparisonsCount: 4,
                directRatingsCount: 1,
              },
            },
            rows: [
              {
                setKey: "set-june",
                date: "2025-06-15",
                outing: {
                  id: OUTING_SHOW,
                  name: "Synthetic Club Night",
                  kind: "concert",
                  startDate: "2025-06-15",
                  endDate: null,
                  place: null,
                },
                label: "Synthetic Act",
                setType: "live",
                artists: [],
                directRatingA: 9,
                directRatingB: 7,
                directGap: 2,
                fittedStarsA: 4.5,
                fittedStarsB: 4.0,
                fittedGap: 0.5,
                comparisonsA: 4,
                comparisonsB: 4,
                consensusRank: 1,
                consensusStars: 4.3,
                consensusSufficient: true,
              },
            ],
            howCalculated: SYNTHETIC_HOW_CALCULATED,
          },
        };
        return { ok: true, data: output } as never;
      }
      throw new Error(`Unexpected op: ${name}`);
    });

    const onChange = vi.fn();
    const onClearHighlight = vi.fn();

    const state: PlotReportState = {
      id: "our_taste",
      tasteScoreMode: "direct",
      tasteSort: "gap",
    };

    const filters: ExploreReportFilter[] = [
      {
        id: `carrier:${VENDOR_SHIP}`,
        filterKey: "carrier",
        value: VENDOR_SHIP,
        label: "Carrier: Synthetic Express",
      },
      {
        id: "date:2025-06",
        label: "Jun 2025",
        dateSpan: {
          from: "2025-06-01",
          to: "2025-06-30",
          basis: "entity_record",
          label: "Jun 2025",
        },
      },
    ];

    const highlight: ExploreHighlight = {
      sourcePanelId: "p0",
      label: "Jun 2025",
      series: makeSyntheticSeries(),
      value: 1,
      dateBasis: "entity_record",
      bucket: {
        key: "2025-06",
        label: "Jun 2025",
        start: "2025-06-01",
        end: "2025-06-30",
        isPartial: false,
      },
      bucketIndex: 0,
    };

    render(
      <Wrapper>
        <PlotReport
          state={state}
          dateFrom="2025-01-01"
          dateTo="2025-12-31"
          onChange={onChange}
          filters={filters}
          highlight={highlight}
          onClearHighlight={onClearHighlight}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Direct set ratings · Alex vs Sam")).toBeTruthy();
    });

    // Compatible date filter narrowed the query; incompatible carrier filter disclosed.
    expect(seenInputs[0]?.dateFrom).toBe("2025-06-01");
    expect(seenInputs[0]?.dateTo).toBe("2025-06-30");
    expect(screen.getByText("Following 1 filter")).toBeTruthy();
    expect(
      screen.getByText(/Unfiltered · Carrier: Synthetic Express/),
    ).toBeTruthy();

    // Only one Rating basis control and one Sort by control exist (no duplicated local pickers).
    expect(screen.queryByLabelText("Sort paired sets")).toBeNull();
    expect(screen.getAllByLabelText("Rating basis")).toHaveLength(1);
    expect(screen.getAllByLabelText("Sort by")).toHaveLength(1);

    // Linked highlight & evidence drill surfaced, with Clear highlight action.
    expect(screen.getByText("Linked highlight")).toBeTruthy();
    expect(
      screen.getByText(/1 matching record in Our taste for Jun 2025/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(onClearHighlight).toHaveBeenCalledTimes(1);
  });

  it("owns a single URL-backed Ticket tier and Festivals only control for Worth It and discloses incompatible highlights", async () => {
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;
    const Wrapper = harness.routerWrapper;
    restoreDispatch = overrideOperationDispatch(async (name) => {
      if (name === "plot.outings") {
        const output: PlotOutingsOutput = {
          report: "worth_it",
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          member: null,
          members: [{ id: MEMBER_ALEX, name: "Alex" }],
          warnings: [],
          worthIt: {
            filters: {
              tier: null,
              festivalsOnly: false,
              includeHistoricalTicketFallback: true,
            },
            summary: {
              outingsCount: 1,
              pricedAndRatedCount: 1,
              missingPriceCount: 0,
              missingRatingCount: 0,
              historicalFallbackCount: 0,
              incompleteAttendanceCount: 0,
              medianTicketCostCents: 12000,
              medianCostPerSetCents: 6000,
              averageRating: 8.5,
            },
            rows: [
              {
                outing: {
                  id: OUTING_SHOW,
                  name: "Synthetic Club Night",
                  kind: "concert",
                  startDate: "2025-06-15",
                  endDate: null,
                  place: null,
                },
                member: { id: MEMBER_ALEX, name: "Alex" },
                tier: "ga",
                rating: 8.5,
                ticketCostCents: 12000,
                ticketPriceSource: "expense",
                hasDualTicketPrice: false,
                attendedSetCount: 2,
                totalOutingSetCount: 2,
                attendanceIncomplete: false,
                costPerAttendedSetCents: 6000,
              },
            ],
            howCalculated: SYNTHETIC_HOW_CALCULATED,
          },
        };
        return { ok: true, data: output } as never;
      }
      throw new Error(`Unexpected op: ${name}`);
    });

    const onChange = vi.fn();

    render(
      <Wrapper>
        <PlotReport
          state={{ id: "worth_it" }}
          dateFrom="2025-01-01"
          dateTo="2025-12-31"
          onChange={onChange}
          highlight={{
            sourcePanelId: "p0",
            dimension: "carrier",
            key: VENDOR_SHIP,
            label: "Synthetic Express",
            series: makeSyntheticSeries(),
            value: 3,
            dateBasis: "shipment_activity",
            bucket: {
              key: "2025-06",
              label: "Jun 2025",
              start: "2025-06-01",
              end: "2025-06-30",
              isPartial: false,
            },
            bucketIndex: 0,
          }}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("Outing value breakdown (1)")).toBeTruthy();
    });

    expect(screen.getAllByLabelText("Ticket tier")).toHaveLength(1);
    expect(screen.queryByLabelText("Outing type")).toBeNull();
    expect(screen.getByText("Highlight not linked")).toBeTruthy();
    expect(screen.getByText(/Shipment activity date/)).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "Festivals only" }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: "worth_it", festivalsOnly: true }),
    );
  });
});
