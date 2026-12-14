/**
 * Pure rules for the compact long periods: how many columns Continuous gets,
 * which parts of a day's header fit, how a compact record reads and ranks.
 * Kept free of React and the DOM so the geometry is testable as numbers.
 */
import type {
  CalendarOverviewEventItem,
  CalendarOverviewItem,
} from "@cubby/schemas/calendar";
import { calendarItemLateDays } from "@cubby/schemas/calendar";
import { CALENDAR_KIND_SPECS } from "@cubby/schemas/calendar-kind-spec";
import type { CSSProperties } from "react";

import {
  calendarColor,
  compactEventTime,
  eventTime,
} from "./calendar-event-style";

/**
 * The narrowest Continuous day that still holds a two-digit date and a
 * five-character figure ("−$1.5k") at the grid's 11px text, with its padding.
 */
export const CONTINUOUS_MIN_CELL_PX = 60;
const CONTINUOUS_MIN_COLUMNS = 10;
const CONTINUOUS_MAX_COLUMNS = 31;

/**
 * Continuous columns from the width a day needs, not a breakpoint: more room
 * adds columns gradually and never shrinks a day below its content.
 */
export function continuousColumns(width: number, gutter: number): number {
  const usable = Math.max(0, width - gutter);
  return Math.min(
    CONTINUOUS_MAX_COLUMNS,
    Math.max(
      CONTINUOUS_MIN_COLUMNS,
      Math.floor(usable / CONTINUOUS_MIN_CELL_PX),
    ),
  );
}

/** A day header's horizontal padding: `ps-1` and `pe-[3px]`. */
export const DAY_HEADER_PADDING_PX = 7;
/** The gap between header parts: `gap-[3px]`. */
export const DAY_HEADER_GAP_PX = 3;
/** One meal dot and its gap. */
const DAY_DOT_PX = 6;
/** The presence mark that stands in for a figure that does not fit. */
export const DAY_MARK_PX = 5;

export type DayHeaderParts = {
  /** Bold month name on a month's first day, or the range's first; 0 for none. */
  month: number;
  /** The date itself, today's badge padding included. */
  date: number;
  /** Today keeps its date badge over the month name when both do not fit. */
  today?: boolean;
  /** Continuous's weekday initial(s), 0 when the layout has none. */
  weekday: number;
  /** Meal dots wanted. */
  dots: number;
  /** The whole figure, sign and suffix included; 0 when the day has none. */
  figure: number;
};

export type DayHeaderFit = {
  month: boolean;
  date: boolean;
  weekday: boolean;
  dots: number;
  /** The figure whole, a presence mark in its place, or nothing to show. */
  figure: "whole" | "mark" | "none";
};

/**
 * What a day's header shows in `cellWidth`. The month name and date come
 * first; when both do not fit, the month name stands for the 1st, except on
 * today, whose badge stays. Then the figure whole, giving up the weekday first
 * and the meal dots next. A figure that still does not fit becomes a presence
 * mark, never partial digits.
 */
export function fitDayHeader(
  cellWidth: number,
  parts: DayHeaderParts,
): DayHeaderFit {
  const room = cellWidth - DAY_HEADER_PADDING_PX;
  const sum = (widths: readonly number[]) =>
    widths
      .filter((part) => part > 0)
      .reduce(
        (total, part, index) =>
          total + part + (index > 0 ? DAY_HEADER_GAP_PX : 0),
        0,
      );
  let month = parts.month > 0;
  let date = true;
  if (month && sum([parts.month, parts.date]) > room) {
    if (parts.today) month = false;
    else date = false;
  }
  const width = (weekday: boolean, dots: number, figure: number) =>
    sum([
      month ? parts.month : 0,
      date ? parts.date : 0,
      weekday ? parts.weekday : 0,
      dots > 0 ? dots * DAY_DOT_PX - 2 : 0,
      figure,
    ]);
  const wantsWeekday = parts.weekday > 0;
  if (parts.figure === 0) {
    const weekday = wantsWeekday && width(true, 0, 0) <= room;
    let dots = parts.dots;
    while (dots > 0 && width(weekday, dots, 0) > room) dots -= 1;
    return { month, date, weekday, dots, figure: "none" };
  }
  for (const weekday of wantsWeekday ? [true, false] : [false])
    for (let dots = parts.dots; dots >= 0; dots -= 1)
      if (width(weekday, dots, parts.figure) <= room)
        return { month, date, weekday, dots, figure: "whole" };
  // A fallback mark still takes a slot. Recheck the month/date pair
  // before placing it, just as for the full figure.
  if (month && date && width(false, 0, DAY_MARK_PX) > room) {
    if (parts.today) month = false;
    else date = false;
  }
  let dots = parts.dots;
  while (dots > 0 && width(false, dots, DAY_MARK_PX) > room) dots -= 1;
  return { month, date, weekday: false, dots, figure: "mark" };
}

/** A compact event's colour: its first calendar's. */
const overviewEventColor = (item: CalendarOverviewEventItem) =>
  calendarColor(item.calendars[0]?.color);

/** A compact event's line: time, recurrence, title. */
export function overviewEventTitle(item: CalendarOverviewEventItem) {
  const time =
    !item.allDay && item.startAt ? compactEventTime(item.startAt) : "";
  return [time, item.recurring ? "↻" : "", item.title]
    .filter(Boolean)
    .join(" ");
}

/** A compact event read aloud: title, time, recurrence and its calendars. */
export function overviewEventLabel(item: CalendarOverviewEventItem) {
  const time =
    !item.allDay && item.startAt ? eventTime(item.startAt) : "All day";
  return [
    item.title,
    time,
    item.recurring ? "Recurring" : null,
    ...item.calendars.map(({ name }) => name),
  ]
    .filter(Boolean)
    .join(", ");
}

/** The calendar stripe a Google event card draws, from its compact calendars. */
export function overviewEventStyle(
  item: CalendarOverviewEventItem,
): CSSProperties {
  const colors = item.calendars.map(({ color }) => calendarColor(color));
  const primary = overviewEventColor(item);
  const stripe =
    colors.length <= 1
      ? `linear-gradient(${primary}, ${primary})`
      : `linear-gradient(to bottom, ${colors
          .map(
            (color, i) =>
              `${color} ${(i / colors.length) * 100}% ${((i + 1) / colors.length) * 100}%`,
          )
          .join(", ")})`;
  return {
    "--google-event-color": primary,
    "--google-event-stripe": stripe,
  } as CSSProperties;
}

/**
 * A compact record's hue from the shared kind table: its domain, or planned
 * spend's warning and overdue states. Events take their calendar's colour.
 */
export function overviewItemColor(
  item: CalendarOverviewItem,
  today: string,
): string {
  if (item.kind === "event") return overviewEventColor(item);
  const spec = CALENDAR_KIND_SPECS[item.kind];
  const planned =
    item.kind === "expense" && item.future
      ? today && item.startDate < today
        ? "overdue"
        : "planned"
      : null;
  const token =
    (planned &&
      "plannedColorTokens" in spec &&
      spec.plannedColorTokens[planned]) ||
    spec.colorToken;
  return `var(--brand-${token})`;
}

/** What a compact record's money line says: a purchase's ledger, an expense's cost. */
export const overviewSpendOf = (item: CalendarOverviewItem) =>
  item.kind === "purchase"
    ? item.ledgerAmount
    : item.kind === "expense"
      ? (item.cost ?? 0)
      : 0;

/** Minutes after midnight in the household's day, from a formatted clock. */
const minuteOfDay = (instant: string) => {
  const match = /(\d{1,2}):(\d{2})\s*([AP]M)?/i.exec(eventTime(instant));
  if (!match) return 0;
  const raw = Number(match[1]);
  const meridiem = match[3]?.toUpperCase();
  const hours = meridiem ? (raw % 12) + (meridiem === "PM" ? 12 : 0) : raw;
  return hours * 60 + Number(match[2]);
};

/**
 * Which single-day record takes a line first, the desktop day order:
 * appointments (all-day, then timed by start), then what is overdue, planned
 * spend, open tasks, larger money, and the rest.
 */
export function overviewChipPriority(
  item: CalendarOverviewItem,
  today: string,
): number {
  if (item.kind === "event")
    return item.allDay || !item.startAt
      ? 99
      : 91 + 7.99 * (1 - minuteOfDay(item.startAt) / 1440);
  if (calendarItemLateDays(item, today) !== null) return 90;
  if (item.kind === "expense" && item.future) return 80;
  if (item.kind === "task" && item.status !== "done") return 70;
  if (item.kind === "expense" || item.kind === "purchase")
    return 50 + Math.min(9, Math.abs(overviewSpendOf(item)) / 400);
  return 30;
}
