import { z } from "zod";

/**
 * A source may project more than one canonical entity kind.
 */
export const calendarSourceKind = z.enum([
  "meal",
  "task",
  "spending",
  "project",
  "planting",
  "shipment",
]);
export type CalendarSourceKind = z.infer<typeof calendarSourceKind>;

export const calendarSourceEntity = (source: CalendarSourceKind) =>
  source === "spending" ? "expense" : source;

/** The entity kinds a calendar item can be (a Spending source yields two). */
export const calendarItemKind = z
  .enum([
    "meal",
    "task",
    "expense",
    "purchase",
    "project",
    "planting",
    "shipment",
  ])
  .meta({ id: "CalendarItemKind" });
export type CalendarItemKind = z.infer<typeof calendarItemKind>;
