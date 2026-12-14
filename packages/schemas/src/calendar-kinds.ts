import { z } from "zod";

/** Calendar sources that project Cubby entities. */
export const entityCalendarSourceKind = z.enum([
  "meal",
  "task",
  "spending",
  "project",
  "planting",
  "shipment",
]);
export type EntityCalendarSourceKind = z.infer<typeof entityCalendarSourceKind>;

/**
 * A source may project more than one canonical entity kind. `event` is the
 * read-only Google Calendar source: it has no Cubby entity behind it.
 */
export const calendarSourceKind = z.enum([
  ...entityCalendarSourceKind.options,
  "event",
]);
export type CalendarSourceKind = z.infer<typeof calendarSourceKind>;

export const calendarSourceEntity = (source: EntityCalendarSourceKind) =>
  source === "spending" ? "expense" : source;

/** The entity kinds a calendar item can be (a Spending source yields two). */
export const entityCalendarItemKind = z.enum([
  "meal",
  "task",
  "expense",
  "purchase",
  "project",
  "planting",
  "shipment",
]);
export type EntityCalendarItemKind = z.infer<typeof entityCalendarItemKind>;

/** Every calendar item kind: the entity kinds plus Google Calendar `event`. */
const calendarItemKind = z
  .enum([...entityCalendarItemKind.options, "event"])
  .meta({ id: "CalendarItemKind" });
export type CalendarItemKind = z.infer<typeof calendarItemKind>;
