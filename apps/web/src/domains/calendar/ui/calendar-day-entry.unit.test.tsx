import {
  calendarPlantingItem,
  calendarProjectItem,
  calendarProjectSource,
} from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { plantingCalendarSourceFixture } from "~/domains/calendar/ui/calendar-source.fixtures";
import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";

import {
  CalendarDayEntryList,
  useCalendarEntryExpansion,
} from "./calendar-day-entry";

afterEach(cleanup);

it("shows a project kind and clean date span before revealing progress", () => {
  const id = testShortcode("project", "PRJ-7M3P");
  const item = calendarProjectItem.parse({
    id,
    kind: "project",
    title: "Raised beds",
    emoji: "🌱",
    status: "in_progress",
    startDate: "2025-12-01",
    endDateExclusive: "2027-08-01",
    interaction: "read-only",
    taskProgress: { done: 8, total: 19 },
    source: entityReadFixture(calendarProjectSource, {
      id,
      kind: "garden",
      fields: {
        kind: fieldValueFixture(
          calendarProjectSource.shape.fields.shape.kind,
          "garden",
        ),
      },
    }),
  });
  const onOpen = vi.fn();
  function DayEntries() {
    return (
      <CalendarDayEntryList
        items={[item]}
        today="2026-12-20"
        inOngoingSection
        expansion={useCalendarEntryExpansion()}
        onOpen={onOpen}
      />
    );
  }
  render(<DayEntries />);

  const toggle = screen.getByRole("button", { name: /Raised beds/ });
  expect(within(toggle).getByText("Garden")).toBeTruthy();
  expect(within(toggle).getByText("🌱")).toBeTruthy();
  expect(toggle.textContent).toContain("Dec 2025 – Jul 2027");
  expect(toggle.textContent).not.toMatch(/ongoing|in progress/i);

  fireEvent.click(toggle);
  expect(screen.getByText("In progress")).toBeTruthy();
  expect(screen.getByText("8/19 tasks")).toBeTruthy();
  expect(screen.getByText("42%")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open Raised beds" }));
  expect(onOpen).toHaveBeenCalledWith(item);
});

it("renders a planned transplant commitment distinctly from recorded actions", () => {
  const id = testShortcode("planting", "PLT-4M9K");
  const item = calendarPlantingItem.parse({
    id,
    kind: "planting",
    milestone: "planned_transplant",
    title: "Example pepper",
    locationName: "Example bed",
    plannedWindow: null,
    startDate: "2026-04-20",
    endDateExclusive: "2026-04-21",
    interaction: "read-only",
    card: {
      statusLabel: null,
      money: null,
      context: "Planned transplant · Example bed",
      contextFull: null,
      detail: "Due in 3 days",
      gap: null,
      tentative: "future",
    },
    source: plantingCalendarSourceFixture(id),
  });
  function DayEntries() {
    return (
      <CalendarDayEntryList
        items={[item]}
        today="2026-04-17"
        expansion={useCalendarEntryExpansion()}
      />
    );
  }
  render(<DayEntries />);

  const toggle = screen.getByRole("button", { name: /Example pepper/ });
  expect(toggle.closest("[data-slot='calendar-day-entry']")).toHaveAttribute(
    "data-tentative",
    "future",
  );
  fireEvent.click(toggle);
  expect(screen.getByText("Planned transplant")).toBeTruthy();
});
