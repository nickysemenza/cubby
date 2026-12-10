import { z } from "zod";

/**
 * A source may project more than one canonical entity kind.
 * @public Names a generated native model.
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
