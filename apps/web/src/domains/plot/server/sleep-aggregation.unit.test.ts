import { describe, expect, it } from "vite-plus/test";

import { householdDateTime } from "~/lib/household-date";

import { aggregateSleepByWakeDate } from "./sleep-aggregation";

function at(plainDate: string, clock: string): Date {
  const [h, m] = clock.split(":").map(Number);
  return householdDateTime(plainDate, (h ?? 0) * 60 + (m ?? 0));
}

describe("sleep interval aggregation (18:00–18:00 wake-date union)", () => {
  it("unions overlapping Watch + iPhone intervals without double-counting and resolves stage conflicts", () => {
    const nights = aggregateSleepByWakeDate(
      [
        // Phone records coarse unspecified sleep 23:00 -> 07:00 (8h)
        {
          start: at("2026-05-01", "23:00:00"),
          end: at("2026-05-02", "07:00:00"),
          label: "asleepUnspecified",
        },
        // Watch records specific stages inside the same window:
        // Deep 23:00 -> 01:00 (2h), Core 01:00 -> 05:00 (4h), REM 05:00 -> 06:30 (1.5h)
        {
          start: at("2026-05-01", "23:00:00"),
          end: at("2026-05-02", "01:00:00"),
          label: "asleepDeep",
        },
        {
          start: at("2026-05-02", "01:00:00"),
          end: at("2026-05-02", "05:00:00"),
          label: "asleepCore",
        },
        {
          start: at("2026-05-02", "05:00:00"),
          end: at("2026-05-02", "06:30:00"),
          label: "asleepREM",
        },
        // inBed must be ignored
        {
          start: at("2026-05-01", "22:30:00"),
          end: at("2026-05-02", "07:30:00"),
          label: "inBed",
        },
      ],
      { dateFrom: "2026-05-01", dateTo: "2026-05-03" },
    );

    const may2 = nights.get("2026-05-02");
    expect(may2).toBeDefined();
    // Total asleep is exactly 8.0h (never 8 + 7.5 = 15.5h)
    expect(may2?.totalAsleepHours).toBe(8);
    expect(may2?.stages).toEqual({
      asleepDeep: 2,
      asleepCore: 4,
      asleepREM: 1.5,
      asleepUnspecified: 0.5, // remaining 06:30 -> 07:00
      awake: 0,
    });
    // Missing nights are omitted (remain null in caller, never 0)
    expect(nights.has("2026-05-01")).toBe(false);
    expect(nights.has("2026-05-03")).toBe(false);
  });

  it("clips intervals crossing a local 18:00 boundary cleanly into adjacent wake dates", () => {
    // Nap from 17:00 -> 19:00 on May 2 splits 1h into wake date May 2 and 1h into wake date May 3
    const nights = aggregateSleepByWakeDate(
      [
        {
          start: at("2026-05-02", "17:00:00"),
          end: at("2026-05-02", "19:00:00"),
          label: "asleepCore",
        },
      ],
      { dateFrom: "2026-05-02", dateTo: "2026-05-03" },
    );

    expect(nights.get("2026-05-02")?.totalAsleepHours).toBe(1);
    expect(nights.get("2026-05-03")?.totalAsleepHours).toBe(1);
  });
});

it("finds later wake windows across both daylight saving transitions", () => {
  const nights = aggregateSleepByWakeDate(
    ["2026-03-08", "2026-11-01"]
      .map((day) => ({
        start: at(day, "00:00"),
        end: at(day, "06:00"),
        label: "asleepCore",
      }))
      .reverse(),
    { dateFrom: "2026-01-01", dateTo: "2026-12-31" },
  );
  expect(nights.size).toBe(2);
  expect(nights.get("2026-03-08")?.totalAsleepHours).toBe(5);
  expect(nights.get("2026-11-01")?.totalAsleepHours).toBe(7);
});
