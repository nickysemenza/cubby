import type { PlotOutingsOutput } from "@cubby/schemas/plot";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { OUTING_REPORTS, OutingReport } from "./index";

let disposeHarness: (() => void) | null = null;

function renderInHarness(ui: ReactNode) {
  const harness = createBrowserTestHarness();
  disposeHarness = harness.dispose;
  const Wrapper = harness.routerWrapper;
  return render(<Wrapper>{ui}</Wrapper>);
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  disposeHarness?.();
  disposeHarness = null;
  vi.unstubAllGlobals();
});

const SYNTHETIC_HOW_CALCULATED = {
  formula: "Synthetic test formula",
  source: "Synthetic source",
  dateBasis: "2025-01-01 to 2025-12-31",
  exclusions: ["Synthetic exclusion"],
};

function makeSyntheticOutput(
  overrides: Partial<PlotOutingsOutput> = {},
): PlotOutingsOutput {
  return {
    report: "year_in_music",
    dateFrom: "2025-01-01",
    dateTo: "2025-12-31",
    member: null,
    members: [
      { id: "PTY-ALEX" as never, name: "Alex" },
      { id: "PTY-SAMS" as never, name: "Sam" },
    ],
    warnings: [],
    yearInMusic: {
      summary: {
        outingsCount: 2,
        showsCount: 1,
        festivalsCount: 1,
        setsCount: 3,
        unconfirmedSetsCount: 1,
        uniqueActsCount: 3,
        firstSightingsCount: 2,
        repeatsCount: 1,
      },
      monthly: [
        {
          month: "2025-06",
          showsCount: 1,
          festivalsCount: 1,
          setsCount: 3,
          uniqueActsCount: 3,
          firstSightingsCount: 2,
          repeatsCount: 1,
        },
      ],
      artists: [],
      outings: [
        {
          id: "OUT-SHW1" as never,
          name: "Synthetic Club Night",
          kind: "concert",
          startDate: "2025-06-10",
          endDate: null,
          place: null,
          setCount: 1,
          uniqueActCount: 1,
        },
        {
          id: "OUT-FST1" as never,
          name: "Synthetic Summer Fest",
          kind: "festival",
          startDate: "2025-06-20",
          endDate: "2025-06-22",
          place: null,
          setCount: 2,
          uniqueActCount: 2,
        },
      ],
      howCalculated: SYNTHETIC_HOW_CALCULATED,
    },
    ...overrides,
  };
}

describe("OUTING_REPORTS and OutingReport", () => {
  it("exports all 9 approved Section 3A reports for Explore discovery", () => {
    expect(OUTING_REPORTS.map((r) => r.id)).toEqual([
      "year_in_music",
      "festival_recap",
      "artist_history",
      "our_taste",
      "worth_it",
      "places",
      "taste_over_time",
      "entertainment_spending",
      "collection_overlap",
    ]);
    for (const item of OUTING_REPORTS) {
      expect(item.title.length).toBeGreaterThan(0);
      expect(item.subtitle.length).toBeGreaterThan(0);
    }
  });

  it("renders Year in Music with ActivityCalendarCard for distinct start dates and highlights matched rows", () => {
    const onChangeReport = vi.fn();
    const { container } = renderInHarness(
      <OutingReport
        data={makeSyntheticOutput()}
        report="year_in_music"
        onChangeReport={onChangeReport}
        highlightedRowKeys={new Set(["OUT-FST1"])}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "My year in music" }),
    ).toBeTruthy();
    expect(screen.getByText(/1 unconfirmed/)).toBeTruthy();
    expect(screen.getByText("Attendance calendar")).toBeTruthy();
    expect(
      screen.getByText(/2 distinct attended outing start dates/),
    ).toBeTruthy();

    const highlighted = container.querySelectorAll('[data-highlighted="true"]');
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]?.textContent).toContain("Synthetic Summer Fest");

    fireEvent.click(screen.getByRole("button", { name: "Our taste" }));
    expect(onChangeReport).toHaveBeenCalledWith("our_taste");
  });

  it("renders a pending panel cleanly when the selected report payload is not loaded yet", () => {
    renderInHarness(
      <OutingReport
        data={makeSyntheticOutput()}
        report="our_taste"
        onChangeReport={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "Our taste" })).toBeTruthy();
    expect(screen.getByText(/Loading Our taste/)).toBeTruthy();
  });

  it("renders Our taste without duplicate local pickers and respects URL-backed scoreMode and sortMode", () => {
    const data = makeSyntheticOutput({
      report: "our_taste",
      ourTaste: {
        memberA: { id: "PTY-ALEX" as never, name: "Alex" },
        memberB: { id: "PTY-SAMS" as never, name: "Sam" },
        sort: "gap",
        overlap: {
          sharedSetsCount: 2,
          sharedDirectRatingsCount: 2,
          sharedRankedSetsCount: 2,
          meanDirectGap: 2.0,
          meanFittedGap: 0.8,
          consensusPoolCount: 2,
          consensusSufficientCount: 2,
          memberAEvidence: {
            activeComparisonsCount: 10,
            directRatingsCount: 2,
          },
          memberBEvidence: {
            activeComparisonsCount: 10,
            directRatingsCount: 2,
          },
        },
        rows: [
          {
            setKey: "set-big-gap",
            artists: [],
            comparisonsA: 3,
            comparisonsB: 4,
            date: "2025-06-10",
            outing: {
              id: "OUT-SHW1" as never,
              name: "Club Night",
              kind: "concert",
              startDate: "2025-06-10",
              endDate: null,
              place: null,
            },
            label: "Synthetic Act One",
            setType: "live",
            directRatingA: 9,
            directRatingB: 5,
            directGap: 4,
            fittedStarsA: 4.5,
            fittedStarsB: 3.5,
            fittedGap: 1.0,
            consensusRank: 2,
            consensusStars: 4.0,
            consensusSufficient: true,
          },
          {
            setKey: "set-close",
            artists: [],
            comparisonsA: 3,
            comparisonsB: 4,
            date: "2025-06-20",
            outing: {
              id: "OUT-FST1" as never,
              name: "Summer Fest",
              kind: "festival",
              startDate: "2025-06-20",
              endDate: null,
              place: null,
            },
            label: "Synthetic Act Two",
            setType: "live",
            directRatingA: 8,
            directRatingB: 8,
            directGap: 0,
            fittedStarsA: 4.2,
            fittedStarsB: 4.1,
            fittedGap: 0.1,
            consensusRank: 1,
            consensusStars: 4.3,
            consensusSufficient: true,
          },
        ],
        howCalculated: SYNTHETIC_HOW_CALCULATED,
      },
    });

    renderInHarness(
      <OutingReport
        data={data}
        report="our_taste"
        onChangeReport={vi.fn()}
        tasteScoreMode="fitted"
        tasteSort="agreement"
        highlightedRowKeys={new Set(["set-close"])}
      />,
    );

    expect(
      screen.getByText("Fitted preference stars · Alex vs Sam"),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Rating basis")).toBeNull();
    expect(screen.queryByLabelText("Sort paired sets")).toBeNull();

    const ledgerHeading = screen.getByRole("heading", {
      name: /Shared set ledger/,
    });
    const ledgerRows = Array.from(
      ledgerHeading.parentElement?.querySelectorAll("li") ?? [],
    );
    expect(ledgerRows[0]?.textContent).toContain("Synthetic Act Two");
    expect(ledgerRows[0]?.getAttribute("data-highlighted")).toBe("true");
  });

  it("renders Worth It without duplicate local pickers and preserves server-filtered rows and summary", () => {
    const data = makeSyntheticOutput({
      report: "worth_it",
      worthIt: {
        filters: {
          tier: "vip",
          festivalsOnly: false,
        },
        summary: {
          outingsCount: 1,
          pricedAndRatedCount: 1,
          missingPriceCount: 0,
          missingRatingCount: 0,
          incompleteAttendanceCount: 0,
          medianTicketCostCents: 25000,
          medianCostPerSetCents: 12500,
          averageRating: 9.0,
        },
        rows: [
          {
            outing: {
              id: "OUT-VIP1" as never,
              name: "Synthetic VIP Show",
              kind: "concert",
              startDate: "2025-07-04",
              endDate: null,
              place: null,
            },
            member: { id: "PTY-ALEX" as never, name: "Alex" },
            tier: "vip",
            rating: 9.0,
            ticketCostCents: 25000,
            ticketPriceSource: "expense",
            attendedSetCount: 2,
            totalOutingSetCount: 2,
            attendanceIncomplete: false,
            costPerAttendedSetCents: 12500,
          },
        ],
        howCalculated: SYNTHETIC_HOW_CALCULATED,
      },
    });

    const { container } = renderInHarness(
      <OutingReport
        data={data}
        report="worth_it"
        onChangeReport={vi.fn()}
        highlightedRowKeys={new Set(["OUT-VIP1:PTY-ALEX"])}
      />,
    );

    expect(screen.queryByLabelText("Ticket tier")).toBeNull();
    expect(screen.queryByLabelText("Outing type")).toBeNull();
    expect(screen.getByText("Outing value breakdown (1)")).toBeTruthy();

    const highlighted = container.querySelectorAll('[data-highlighted="true"]');
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]?.textContent).toContain("Synthetic VIP Show");

    const missingPriceDetail = screen.getByText(
      "No ticket amount attributed to this attendee",
    );
    expect(missingPriceDetail.className).not.toContain("truncate");
  });
});
