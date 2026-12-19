import {
  COACHING_ALGORITHM_VERSION,
  type CoachingDailyStateOut,
} from "@cubby/schemas/coaching";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";

import { loggingCoverage, LoggingCoverageCalendar } from "./logging-coverage";

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

function makeDay(
  overrides: Partial<CoachingDailyStateOut> &
    Pick<CoachingDailyStateOut, "date">,
): CoachingDailyStateOut {
  return {
    algorithmVersion: COACHING_ALGORITHM_VERSION,
    intakeFiberG: null,
    completenessSource: "inferred",
    isHeld: false,
    hasEstimates: false,
    scaleWeightKg: null,
    trendWeightKg: null,
    weightVelocityKgPerWeek: null,
    weightSource: null,
    intakeKcal: null,
    intakeProteinG: null,
    intakeCarbsG: null,
    intakeFatG: null,
    intakeSource: null,
    dayCompleteness: "untracked",
    expenditureKcal: null,
    expenditureStatus: "none",
    expenditureUncertaintyKcal: null,
    confidence: "low",
    holdReason: null,
    benchmarks: null,
    ...overrides,
  };
}

describe("LoggingCoverageCalendar", () => {
  const series: CoachingDailyStateOut[] = [
    makeDay({
      date: "2026-07-01",
      intakeKcal: 2100,
      dayCompleteness: "complete",
    }),
    makeDay({
      date: "2026-07-02",
      intakeKcal: 0,
      dayCompleteness: "fasting",
    }),
    makeDay({
      date: "2026-07-03",
      intakeKcal: 950,
      dayCompleteness: "partial",
    }),
    makeDay({
      date: "2026-07-04",
      intakeKcal: 1800,
      dayCompleteness: "uncertain",
    }),
    makeDay({
      date: "2026-07-05",
      intakeKcal: null,
      dayCompleteness: "untracked",
    }),
  ];

  it("distinguishes explicit fasting from unlogged missing days in coverage state", () => {
    const result = loggingCoverage(series, "2026-07-06");
    expect(result.logged).toBe(4);
    expect(result.complete).toBe(2);
    expect(result.fasting).toBe(1);
    expect(result.dayStates.get("2026-07-01")).toBe("observed");
    expect(result.dayStates.get("2026-07-02")).toBe("observed");
    expect(result.dayStates.get("2026-07-03")).toBe("partial");
    expect(result.dayStates.get("2026-07-04")).toBe("estimated");
    expect(result.dayStates.get("2026-07-05")).toBe("missing");
  });

  it("renders distinct missing, fasting, partial, and uncertain blocks with accessible labels", () => {
    const { container } = render(
      <ColorSchemeOverrideProvider value="light">
        <LoggingCoverageCalendar series={series} asOfDate="2026-07-06" />
      </ColorSchemeOverrideProvider>,
    );

    expect(
      screen.getByText(/4 of 84 days logged · 2 complete · 1 fasting/),
    ).toBeVisible();
    const legend = container.querySelector(
      '[data-slot="activity-calendar-legend"]',
    );
    expect(legend).toHaveTextContent("Not logged");
    expect(legend).toHaveTextContent("Explicit fasting");
    expect(legend).toHaveTextContent("Partial / uncertain");
    expect(legend).toHaveTextContent("Complete");

    const fastingRect = container.querySelector('rect[data-date="2026-07-02"]');
    const partialRect = container.querySelector('rect[data-date="2026-07-03"]');
    const uncertainRect = container.querySelector(
      'rect[data-date="2026-07-04"]',
    );
    const unloggedRect = container.querySelector(
      'rect[data-date="2026-07-05"]',
    );

    expect(fastingRect).toHaveAttribute("data-state", "observed");
    expect(fastingRect?.getAttribute("aria-label")).toContain(
      "explicit fasting (0 kcal)",
    );
    expect(partialRect).toHaveAttribute("data-state", "partial");
    expect(uncertainRect).toHaveAttribute("data-state", "estimated");
    expect(unloggedRect).toHaveAttribute("data-state", "missing");
    expect(unloggedRect?.getAttribute("aria-label")).toContain("not logged");
  });
});
