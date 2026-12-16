import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ScheduleGrid,
  scheduleDayIndex,
  scheduleScrollLeft,
  type ScheduleRow,
} from "./schedule-grid";

const rows: ScheduleRow[] = [
  {
    id: "group",
    name: "Garden",
    depth: 0,
    group: true,
    expandable: true,
    expanded: true,
    segments: [],
  },
  {
    id: "dated",
    name: "Sow peas",
    depth: 1,
    segments: [
      {
        id: "sow",
        label: "Sown",
        startDate: "2026-03-08",
        variant: "milestone",
      },
      {
        id: "grow",
        label: "Growing",
        startDate: "2026-03-08",
        endDate: "2026-03-10",
        variant: "range",
      },
    ],
  },
  {
    id: "undated",
    name: "Plant later",
    depth: 1,
    segments: [],
    noDateLabel: "No planting date",
  },
];

describe("ScheduleGrid", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps household date boundaries stable across daylight-saving changes", () => {
    expect(
      scheduleDayIndex("2026-03-10")! - scheduleDayIndex("2026-03-08")!,
    ).toBe(2);
    expect(scheduleDayIndex("2026-02-30")).toBeNull();
  });

  it("centers the focus day in the date area and clamps at window edges", () => {
    const start = scheduleDayIndex("2015-01-01")!;
    const today = scheduleDayIndex("2026-09-23")!;
    const left = scheduleScrollLeft(today, start, 4, 900, 20_000);
    expect(left).toBeCloseTo((today - start + 0.5) * 4 - (900 - 368) / 2);
    expect(scheduleScrollLeft(start, start, 4, 900, 20_000)).toBe(0);
    expect(scheduleScrollLeft(start + 100, start, 4, 900, 640)).toBe(108);
  });

  it("keeps an undated lane and renders multiple milestones on one row", () => {
    render(
      <ScheduleGrid
        rows={rows}
        window={{ startDate: "2026-03-08", endDate: "2026-03-10" }}
        ariaLabel="Garden schedule"
      />,
    );

    expect(
      screen.getByRole("grid", { name: "Garden schedule" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: /Sown, Mar 8/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: /Growing, Mar 8 to Mar 10/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("row", { name: /Plant later, No planting date/ }),
    ).toBeInTheDocument();
  });

  it("moves between rows and expands a hierarchy with the keyboard", () => {
    const onToggle = vi.fn();
    const onRowActivate = vi.fn();
    render(
      <ScheduleGrid
        rows={rows}
        window={{ startDate: "2026-03-08", endDate: "2026-03-10" }}
        ariaLabel="Garden schedule"
        onToggle={onToggle}
        onRowActivate={onRowActivate}
      />,
    );

    const group = screen.getByRole("row", { name: "Garden" });
    group.focus();
    fireEvent.keyDown(group, { key: "ArrowDown" });
    const dated = screen.getByRole("row", { name: "Sow peas" });
    expect(dated).toHaveFocus();
    fireEvent.keyDown(dated, { key: "Enter" });
    expect(onRowActivate).toHaveBeenCalledWith(rows[1]);
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(onToggle).toHaveBeenCalledWith("group");
  });

  it("uses measured date geometry for the controlled zoom and selected-day scroll", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.setSystemTime(new Date("2026-03-18T18:00:00Z"));
    const onScaleChange = vi.fn();
    const fixture = (anchorDate: string) => (
      <ScheduleGrid
        rows={rows}
        window={{ startDate: "2026-03-01", endDate: "2026-03-31" }}
        ariaLabel="Calendar schedule"
        viewport={{ anchorDate, scale: "day", onScaleChange }}
      />
    );
    const { rerender } = render(fixture("2026-03-19"));
    const grid = screen.getByRole("grid", { name: "Calendar schedule" });
    expect(grid.firstElementChild).toHaveStyle({ width: "968px" });
    expect(grid.scrollLeft).toBe(156);
    expect(screen.getByRole("button", { name: "1 month" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "12 months" }));
    expect(onScaleChange).toHaveBeenCalledWith("month");
    expect(screen.getByRole("button", { name: "12 months" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    grid.scrollLeft = 100;
    rerender(fixture("2026-03-19"));
    expect(grid.scrollLeft).toBe(100);
    rerender(fixture("2026-03-17"));
    expect(grid.scrollLeft).toBe(108);
    fireEvent.click(screen.getByRole("button", { name: "Center today" }));
    expect(grid.scrollLeft).toBe(132);
  });

  it("keeps the final one-day week as a tick with its full date available", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    render(
      <ScheduleGrid
        rows={rows}
        window={{ startDate: "2026-10-01", endDate: "2026-12-31" }}
        layout="rows"
        ariaLabel="Calendar schedule"
        viewport={{
          anchorDate: "2026-11-14",
          scale: "week",
          onScaleChange: vi.fn(),
        }}
      />,
    );
    const last = screen.getByTitle("Dec 31");
    expect(last).toHaveStyle({ width: "8px" });
    expect(last.firstElementChild).toHaveClass("sr-only");
    expect(screen.getByText("Dec 24")).not.toHaveClass("sr-only");
  });

  it("fits and places annual ticks and packed labels using the same date width", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1400);
    const name = "A long task on the last day of the year";
    const lastDayRow: ScheduleRow = {
      id: "last",
      name,
      depth: 1,
      segments: [
        { id: "due", label: "Due", startDate: "2024-12-31", variant: "range" },
      ],
    };
    const otherLastDay = { ...lastDayRow, id: "same-day", name: "Second task" };
    const activate = vi.fn();
    render(
      <ScheduleGrid
        rows={[...rows, lastDayRow, otherLastDay]}
        window={{ startDate: "2024-01-01", endDate: "2024-12-31" }}
        layout="packed"
        ariaLabel="Calendar schedule"
        viewport={{
          anchorDate: "2024-02-29",
          scale: "month",
          onScaleChange: vi.fn(),
        }}
        onRowActivate={activate}
      />,
    );

    const grid = screen.getByRole("grid", { name: "Calendar schedule" });
    const dec = screen.getByText("Dec 2024");
    const task = screen.getByRole("button", {
      name: /A long task on the last day/,
    });
    const second = screen.getByRole("button", { name: /Second task/ });
    const dayWidth = (1400 - 336) / 366;
    expect(grid.firstElementChild).toHaveStyle({ width: "1400px" });
    expect(parseFloat(dec.style.left)).toBeCloseTo(335 * dayWidth);
    expect(parseFloat(dec.style.width)).toBeCloseTo(31 * dayWidth);
    expect(
      parseFloat(task.style.left) + parseFloat(task.style.width),
    ).toBeCloseTo(365 * dayWidth - 4);
    expect(task.style.top).not.toBe(second.style.top);
    fireEvent.click(task);
    expect(activate).toHaveBeenCalledWith(lastDayRow);
    expect(
      screen.getByRole("button", { name: "Plant later, No planting date" }),
    ).toBeInTheDocument();
  });

  it("only renders the mobile list at the phone breakpoint", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const renderLabel = vi.fn((row: ScheduleRow) => row.name);
    render(
      <ScheduleGrid
        rows={rows}
        window={{ startDate: "2026-03-08", endDate: "2026-03-10" }}
        ariaLabel="Garden schedule"
        renderLabel={renderLabel}
      />,
    );

    expect(renderLabel).toHaveBeenCalledTimes(rows.length);
    expect(
      screen.getByRole("list", { name: "Garden schedule" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("grid")).toBeNull();
  });
});
