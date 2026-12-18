import type { PlotOutingsOutput } from "@cubby/schemas/plot";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { OUTING_REPORTS, OutingReport } from "./index";

function makeSyntheticOutput(): PlotOutingsOutput {
  const howCalculated = {
    formula: "Synthetic test formula",
    source: "Synthetic source",
    dateBasis: "2025-01-01 to 2025-12-31",
    exclusions: ["Synthetic exclusion"],
  };

  return {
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
        setsCount: 4,
        uniqueActsCount: 3,
        firstSightingsCount: 2,
        repeatsCount: 1,
      },
      monthly: [
        {
          month: "2025-06",
          showsCount: 0,
          festivalsCount: 1,
          setsCount: 3,
          uniqueActsCount: 3,
          firstSightingsCount: 2,
          repeatsCount: 1,
        },
      ],
      artists: [],
      outings: [],
      howCalculated,
    },
    festivalRecap: {
      selectedFestival: null,
      availableFestivals: [],
      days: [],
      stages: [],
      heatmap: [],
      sets: [],
      favorites: [],
      discoveries: [],
      attendanceSummary: {
        festivalAttendees: [],
        sharedSetsCount: 0,
        individualSetsCount: 0,
        unrecordedSetsCount: 0,
        note: "Missing set attendance is shown as unknown.",
      },
      howCalculated,
    },
    artistHistory: {
      selectedArtist: null,
      availableArtists: [],
      creditConvention: "billed",
      summary: {
        totalSets: 0,
        directSets: 0,
        groupCreditSets: 0,
        soloSets: 0,
        jointBillSets: 0,
        liveSets: 0,
        djSets: 0,
        comedySets: 0,
        firstSeenDate: null,
        lastSeenDate: null,
        averageDirectRating: null,
      },
      appearances: [],
      howCalculated,
    },
    ourTaste: {
      memberA: { id: "PTY-ALEX" as never, name: "Alex" },
      memberB: { id: "PTY-SAMS" as never, name: "Sam" },
      sort: "gap",
      overlap: {
        sharedSetsCount: 0,
        sharedDirectRatingsCount: 0,
        sharedRankedSetsCount: 0,
        consensusPoolCount: 0,
        consensusSufficientCount: 0,
        meanDirectGap: null,
        meanFittedGap: null,
        memberAEvidence: { directRatingsCount: 0, activeComparisonsCount: 0 },
        memberBEvidence: { directRatingsCount: 0, activeComparisonsCount: 0 },
      },
      rows: [],
      howCalculated,
    },
    worthIt: {
      filters: {
        tier: null,
        festivalsOnly: false,
        includeHistoricalTicketFallback: true,
      },
      summary: {
        outingsCount: 0,
        pricedAndRatedCount: 0,
        missingPriceCount: 0,
        missingRatingCount: 0,
        incompleteAttendanceCount: 0,
        historicalFallbackCount: 0,
        medianTicketCostCents: null,
        medianCostPerSetCents: null,
        averageRating: null,
      },
      rows: [],
      howCalculated,
    },
    places: {
      summary: {
        mappedPlacesCount: 0,
        unmappedPlacesCount: 0,
        clustersCount: 0,
        citiesCount: 0,
        totalVisits: 0,
        repeatVenuesCount: 0,
      },
      clusters: [],
      venues: [],
      unmappedPlaces: [],
      cities: [],
      howCalculated,
    },
    tasteOverTime: {
      byAttendanceYear: [],
      bySetType: [],
      byYearAndSetType: [],
      votingActivity: [],
      retrospectiveNotice:
        "Ratings grouped by attendance year are retrospective preferences.",
      howCalculated,
    },
    entertainmentSpending: {
      dateBasis: "outing",
      dateBasisLabel: "Outing date",
      summary: {
        totalCents: 0,
        ticketsCents: 0,
        travelCents: 0,
        lodgingCents: 0,
        otherTripCents: 0,
        expenseCount: 0,
        deduplicatedOverlapCount: 0,
        undatedExcludedCount: 0,
      },
      monthly: [],
      rows: [],
      howCalculated,
    },
    collectionOverlap: {
      creditConvention: "billed",
      summary: {
        bothCount: 0,
        seenOnlyCount: 0,
        ownedOnlyCount: 0,
        overlapRate: null,
        totalOwnedMediaProducts: 0,
        compilationProductCount: 0,
      },
      rows: [],
      howCalculated,
    },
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

  it("renders active report and invokes onChangeReport when switching tabs", () => {
    const onChangeReport = vi.fn();
    render(
      <OutingReport
        data={makeSyntheticOutput()}
        report="year_in_music"
        onChangeReport={onChangeReport}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "My year in music" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Our taste" }));
    expect(onChangeReport).toHaveBeenCalledWith("our_taste");
  });
});
