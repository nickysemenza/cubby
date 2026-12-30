import type { CalendarEventItem } from "@cubby/schemas/calendar";
import type { CSSProperties } from "react";

import { formatInstant } from "~/lib/date-format";

import "./calendar-event.css";

export const GOOGLE_EVENT_COLOR = "#4285f4";
export const calendarColor = (value: string | undefined) =>
  value && /^#[\da-f]{6}$/i.test(value) ? value : GOOGLE_EVENT_COLOR;

type EventCalendarColors = {
  calendars: readonly Pick<
    CalendarEventItem["calendars"][number],
    "color" | "name"
  >[];
};
type EventCalendarText = Pick<
  CalendarEventItem,
  "title" | "allDay" | "recurring" | "startAt"
>;

export const eventColor = (item: EventCalendarColors) =>
  calendarColor(item.calendars[0]?.color);

export function calendarEventStyle(item: EventCalendarColors): CSSProperties {
  const colors = item.calendars.map(({ color }) => calendarColor(color));
  const primary = eventColor(item);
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

export const calendarEventClass = "google-calendar-event text-foreground";

export const eventTime = (instant: string) => formatInstant(instant, "clock");

export const compactEventTime = (instant: string) =>
  eventTime(instant)
    .replace(/:00(?=\s)/, "")
    .replace(/\s*([AP])M$/, (_, p: string) => p.toLowerCase());

export function calendarEventTitle(item: EventCalendarText) {
  const time =
    !item.allDay && item.startAt ? compactEventTime(item.startAt) : "";
  return [time, item.recurring ? "↻" : "", item.title]
    .filter(Boolean)
    .join(" ");
}

export function calendarEventLabel(
  item: EventCalendarText & EventCalendarColors,
) {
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

export function googleEventUrl(value: string | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      ["calendar.google.com", "www.google.com"].includes(url.hostname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
