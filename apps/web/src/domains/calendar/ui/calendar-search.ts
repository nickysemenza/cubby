import {
  calendarSourceKind,
  entityCalendarItemKind,
  type CalendarItemKind,
  entityCalendarSourceKind,
  type EntityCalendarSourceKind,
} from "@cubby/schemas/calendar-kinds";
import { multiFilterSpec } from "@cubby/schemas/entity-definitions/list-filters";
import { ORDER_SCOPES } from "@cubby/schemas/values/filter";
import { z } from "zod";

import { urlStringParam } from "~/lib/search-params";

export const calendarDateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .catch(undefined);

export const calendarPeriodParam = z
  .enum(["4-weeks", "month", "fortnight", "week"])
  .optional()
  .catch(undefined);

const calendarViewPeriodParam = z
  .enum([
    "4-weeks",
    "month",
    "fortnight",
    "week",
    "quarter",
    "half-year",
    "year",
    "schedule",
  ])
  .optional()
  .catch(undefined);

// Lives here, not beside the filter specs, because the route's eager
// `beforeLoad` reads it and the specs module pulls in React and filter UI.
// Entity sources only: Google Calendar events carry no entity metadata or
// entity filters.
export const entityCalendarKinds: EntityCalendarSourceKind[] = [
  ...entityCalendarSourceKind.options,
];
export const calendarKinds = calendarSourceKind.options;

export const calendarFilterKey = (
  kind: EntityCalendarSourceKind,
  key: string,
) => `${kind}.${key}`;

/** The Show filter over item kinds; its URL keys are `kinds` and
 * `kindsExclude`. Here, not beside the specs, so the route can read it eagerly. */
export const CALENDAR_KINDS_FILTER = "kinds";
export const calendarKindsFilterCore = multiFilterSpec({
  columnId: CALENDAR_KINDS_FILTER,
  kind: "multiselect",
});

/** The household-member filter; its URL keys are `members` and `membersExclude`. */
export const CALENDAR_MEMBERS_FILTER = "members";
export const calendarMembersFilterCore = multiFilterSpec({
  columnId: CALENDAR_MEMBERS_FILTER,
  kind: "multiselect",
});

/** The record open in the inspector, as `kind:id` (`meal:MEA-7K2P`). */
export type CalendarRecordRef = { kind: CalendarItemKind; id: string };

export const formatCalendarRecord = (record: CalendarRecordRef) =>
  `${record.kind}:${record.id}`;

/** A `record` param back to its kind and id; anything else is no record. */
export function parseCalendarRecord(
  value: string | undefined,
): CalendarRecordRef | undefined {
  if (!value) return undefined;
  const split = value.indexOf(":");
  const kind = entityCalendarItemKind
    .or(z.literal("event"))
    .safeParse(value.slice(0, split));
  const id = value.slice(split + 1);
  return split > 0 && kind.success && id ? { kind: kind.data, id } : undefined;
}

const calendarRecordParam = z
  .string()
  .refine((value) => parseCalendarRecord(value) !== undefined)
  .optional()
  .catch(undefined);

/** How the long periods shade their days (`?shade=`); absent is Items. */
const calendarShade = z.enum(["events", "spend", "cooking", "busyness"]);

/**
 * View and Google Calendar fields sit outside the source-filter catchall.
 */
export const yearLayouts = ["weeks", "months", "continuous"] as const;
export type CalendarYearLayout = (typeof yearLayouts)[number];

export const calendarSearchSchema = z
  .object({
    period: calendarViewPeriodParam,
    scheduleZoom: z.enum(["day", "week", "month"]).optional().catch(undefined),
    scheduleLayout: z.enum(["packed", "rows"]).optional().catch(undefined),
    scheduleKinds: urlStringParam,
    scheduleKindsExclude: urlStringParam,
    date: calendarDateParam,
    day: calendarDateParam,
    record: calendarRecordParam,
    timed: urlStringParam.pipe(z.enum(["1", "0"]).optional().catch(undefined)),
    hideRecurring: urlStringParam.pipe(
      z.literal("1").optional().catch(undefined),
    ),
    calendars: urlStringParam,
    calendarsExclude: urlStringParam,
    orders: z.enum(ORDER_SCOPES).optional().catch(undefined),
    yearLayout: z.enum(yearLayouts).optional().catch(undefined),
    shade: calendarShade.optional().catch(undefined),
  })
  .catchall(z.preprocess((value) => value, urlStringParam));
export const calendarSearchDefaults = Object.fromEntries(
  Object.keys(calendarSearchSchema.shape).map((key) => [key, undefined]),
);
