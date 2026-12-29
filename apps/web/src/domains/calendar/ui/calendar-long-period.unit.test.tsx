import type { CalendarOverviewDay } from "@cubby/schemas/calendar";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  CalendarLongPeriod,
  CalendarLongPeriodPlaceholder,
} from "./calendar-long-period";

const day = (actualSpend: number): CalendarOverviewDay => ({
  actualSpend,
  plannedSpend: 0,
  taskCount: 0,
  openTaskCount: 0,
  mealCount: 0,
  dinnerCount: 0,
  unslottedMealCount: 0,
  itemCount: 0,
  busyCount: 0,
});
const view = {
  start: "2027-02-01",
  end: "2027-03-02",
  period: "year",
  yearLayout: "continuous",
} as const;
const noop = () => undefined;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(5_000);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows both monthly spending totals when two month starts share a Continuous row", () => {
  render(
    <CalendarLongPeriod
      {...view}
      items={[]}
      summaries={{ "2027-02-01": day(12), "2027-03-01": day(24) }}
      rolled={{ date: "", keys: new Set() }}
      today="2027-02-15"
      shade="spend"
      showsMeals={false}
      onSelectDay={noop}
      onInspect={noop}
      onOpenSeason={noop}
      onNewProject={noop}
      onOpenRange={noop}
    />,
  );
  const row = screen.getByRole("rowheader", {
    name: /February 2027.*March 2027/,
  });
  expect(row.textContent).toContain("$12");
  expect(row.textContent).toContain("$24");
}, 15_000);

it("announces only month names while the overview totals load", () => {
  render(<CalendarLongPeriodPlaceholder {...view} />);
  expect(
    screen.getByRole("rowheader", { name: "February 2027. March 2027" }),
  ).toBeDefined();
});
