import { describe, expect, it } from "vite-plus/test";

import { householdLocalDate } from "~/lib/household-date";

import { activityDay, activityInstant } from "./detail-activity";

describe("activity calendar days", () => {
  it("keeps a calendar-date event on its own household day", () => {
    const event = { date: "2026-03-14T00:00:00.000Z", allDay: true };
    expect(activityDay(event)).toBe("2026-03-14");
    expect(householdLocalDate(activityInstant(event))).toBe("2026-03-14");
  });

  it("reads a bare date-only string as a day, not UTC midnight", () => {
    const event = { date: "2026-03-14", allDay: false };
    expect(activityDay(event)).toBe("2026-03-14");
    expect(householdLocalDate(activityInstant(event))).toBe("2026-03-14");
  });

  it("keeps a timed event as its instant", () => {
    const event = { date: "2026-03-14T03:00:00.000Z", allDay: false };
    expect(activityInstant(event).toISOString()).toBe(
      "2026-03-14T03:00:00.000Z",
    );
    // 03:00 UTC is the previous evening in the household zone.
    expect(activityDay(event)).toBe("2026-03-13");
  });
});
