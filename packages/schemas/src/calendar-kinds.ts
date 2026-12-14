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

/**
 * @public `google` is an ordinary calendar on a connected account; `birthdays` and
 * `us_holidays` are Google's built-in calendars; `company_holidays` is the
 * household-wide virtual source with no account.
 */
export const googleCalendarKindSchema = z
  .enum(["google", "birthdays", "us_holidays", "company_holidays"])
  .meta({ id: "GoogleCalendarKind" });
export type GoogleCalendarKind = z.infer<typeof googleCalendarKindSchema>;

/** @public */
export const googleCalendarSyncModeSchema = z.enum([
  "idle",
  "full",
  "incremental",
]);
export type GoogleCalendarSyncMode = z.infer<
  typeof googleCalendarSyncModeSchema
>;

/** @public */
export const googleCalendarSyncTriggerSchema = z.enum([
  "scheduled",
  "manual",
  "stale",
]);
export type GoogleCalendarSyncTrigger = z.infer<
  typeof googleCalendarSyncTriggerSchema
>;

/** @public */
export const googleCalendarReceiptStatusSchema = z
  .enum(["ok", "error", "auth_required"])
  .meta({ id: "GoogleCalendarReceiptStatus" });
export type GoogleCalendarReceiptStatus = z.infer<
  typeof googleCalendarReceiptStatusSchema
>;
