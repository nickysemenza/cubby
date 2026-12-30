import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { CalendarDayInteractionProvider } from "../calendar-day-interaction";
import { EventCalendarGrid } from "./event-calendar";
import type { CalendarEvent } from "./event-calendar-types";

const plainDay = (day: number) => `2026-07-${String(day).padStart(2, "0")}`;
const date = (day: number) => new Date(`${plainDay(day)}T00:00:00Z`);
const anchor = date(5);
const syntheticEvent = (day: number): CalendarEvent => ({
  id: "synthetic",
  title: "Synthetic event",
  start: date(day),
  end: date(day + 1),
  allDay: true,
});
const noop = () => {};

function Grid({
  events = [],
  date: anchorDate = anchor,
}: {
  events?: CalendarEvent[];
  date?: Date;
}) {
  return (
    <EventCalendarGrid
      adaptive
      period="week"
      date={anchorDate}
      timeZone="UTC"
      events={events}
      onEventsChange={noop}
      renderEvent={({ occurrence }) => occurrence.event.title}
    />
  );
}

const chip = (container: HTMLElement) =>
  container.querySelector<HTMLElement>("[data-slot=event-calendar-event]")!;

it("restores a remounted chip inside its own grid", () => {
  const { container, rerender } = render(<Grid events={[syntheticEvent(5)]} />);
  const source = chip(container);
  act(() => source.focus());
  rerender(<Grid events={[syntheticEvent(6)]} />);
  expect(source.isConnected).toBe(false);
  expect(document.activeElement).toBe(chip(container));
});

it("discards focus when the originating grid loses the chip or changes weeks", () => {
  const first = render(<Grid events={[syntheticEvent(5)]} />);
  act(() => chip(first.container).focus());
  first.rerender(<Grid events={[]} />);
  const second = render(<Grid events={[syntheticEvent(5)]} />);
  expect(document.activeElement).toBe(document.body);
  first.rerender(<Grid events={[syntheticEvent(5)]} />);
  expect(document.activeElement).toBe(document.body);

  act(() => chip(first.container).focus());
  first.rerender(<Grid date={date(12)} events={[syntheticEvent(12)]} />);
  expect(document.activeElement).toBe(document.body);
  expect(chip(second.container).isConnected).toBe(true);
});

it("opens the hidden preview and moves keyboard focus after the day is visible", () => {
  const { container } = render(
    <CalendarDayInteractionProvider
      days={Array.from({ length: 14 }, (_, i) => plainDay(i + 5))}
      today={plainDay(5)}
      onSelectDay={noop}
      range={null}
      onRangeChange={noop}
    >
      <Grid />
    </CalendarDayInteractionProvider>,
  );
  const cell = (day: number) =>
    container.querySelector<HTMLElement>(
      `[data-calendar-day="${plainDay(day)}"]`,
    )!;
  const target = cell(12);
  const nativeFocus = target.focus.bind(target);
  // jsdom has no layout and otherwise lets a hidden gridcell receive focus.
  vi.spyOn(target, "focus").mockImplementation(() => {
    if (!target.closest("[hidden]")) nativeFocus();
  });
  const disclosure = screen.getByRole("button", { name: /next week/i });
  fireEvent.click(disclosure);
  expect(target.closest("[hidden]")).not.toBeNull();
  act(() => cell(5).focus());
  fireEvent.keyDown(cell(5), { key: "ArrowDown" });
  expect(target.closest("[hidden]")).toBeNull();
  expect(document.activeElement).toBe(target);

  fireEvent.click(disclosure);
  expect(document.activeElement).toBe(disclosure);
  expect(cell(5).tabIndex).toBe(0);
});
