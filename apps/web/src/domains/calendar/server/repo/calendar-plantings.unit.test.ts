import { calendarPlantingItem } from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { calendarCardFor } from "~/domains/calendar/server/policy/calendar-card";
import {
  type CalendarPlantingRow,
  mapPlantingItems,
} from "~/domains/calendar/server/repo/calendar-plantings";
import { plantingCalendarSourceFixture } from "~/domains/calendar/ui/calendar-source.fixtures";

const baseRow = (
  overrides: Partial<CalendarPlantingRow> = {},
): CalendarPlantingRow => ({
  shortcode: testShortcode("planting", "tomato"),
  plantShortcode: testShortcode("plant", "tomato"),
  plantName: "Example tomato",
  gardenGuideKey: "tomato",
  locationShortcode: testShortcode("location", "bed-1"),
  locationName: "Example bed",
  plannedWindow: null,
  sowedOn: null,
  plannedTransplantOn: null,
  transplantedOn: null,
  finishedOn: null,
  ...overrides,
});

describe("calendar planting commitments and milestones", () => {
  const window = { startDate: "2026-04-01", endDateExclusive: "2026-05-01" };

  it("emits open plannedTransplantOn dates as tentative commitments and suppresses them once transplanted", () => {
    const openCommitment = mapPlantingItems(
      [
        baseRow({
          sowedOn: "2026-04-02",
          plannedTransplantOn: "2026-04-18",
        }),
      ],
      window,
    );
    expect(
      openCommitment.map((item) =>
        item.kind === "planting"
          ? [item.milestone, item.startDate]
          : [item.kind],
      ),
    ).toEqual([
      ["sowed", "2026-04-02"],
      ["planned_transplant", "2026-04-18"],
    ]);

    const commitment = openCommitment[1]!;
    expect(commitment.kind).toBe("planting");
    if (commitment.kind !== "planting") throw new Error("expected planting");
    const plannedCard = calendarCardFor(
      calendarPlantingItem.parse({
        ...commitment,
        source: plantingCalendarSourceFixture(commitment.id),
      }),
      "2026-04-15",
    );
    expect(plannedCard).toMatchObject({
      context: "Planned transplant · Example bed",
      detail: "Due in 3 days",
      tentative: "future",
    });

    const recorded = mapPlantingItems(
      [
        baseRow({
          sowedOn: "2026-04-02",
          plannedTransplantOn: "2026-04-18",
          transplantedOn: "2026-04-20",
        }),
      ],
      window,
    );
    expect(
      recorded.map((item) =>
        item.kind === "planting"
          ? [item.milestone, item.startDate]
          : [item.kind],
      ),
    ).toEqual([
      ["sowed", "2026-04-02"],
      ["transplanted", "2026-04-20"],
    ]);
  });

  it("does not emit calendar items for undated free-text plans", () => {
    const undated = mapPlantingItems(
      [baseRow({ plannedWindow: "after the rain" })],
      window,
    );
    expect(undated).toEqual([]);
  });
});
