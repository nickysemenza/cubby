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
    expect(screen.getByText(/1 unconfirmed/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Our taste" }));
    expect(onChangeReport).toHaveBeenCalledWith("our_taste");
  });

  it("renders a pending panel cleanly when the selected report payload is not loaded yet", () => {
    render(
      <OutingReport
        data={makeSyntheticOutput()}
        report="our_taste"
        onChangeReport={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "Our taste" })).toBeTruthy();
    expect(screen.getByText(/Loading Our taste/)).toBeTruthy();
  });
});
