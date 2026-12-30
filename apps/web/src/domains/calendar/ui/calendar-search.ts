import {
  calendarSourceKind,
  entityCalendarItemKind,
  type CalendarItemKind,
  entityCalendarSourceKind,
  type EntityCalendarSourceKind,
} from "@cubby/schemas/calendar-kinds";
import { multiFilterSpec } from "@cubby/schemas/entity-definitions/list-filters";
import { CALENDAR_VIEW_PERIODS } from "@cubby/schemas/values/calendar-layout/period";
import { ORDER_SCOPES } from "@cubby/schemas/values/filter";
import { z } from "zod";

import { urlPlainDateParam, urlStringParam } from "~/lib/search-params";

export const calendarDateParam = urlPlainDateParam;

export const calendarPeriodParam = z
  .enum(["4-weeks", "month", "fortnight", "week"])
  .optional()
  .catch(undefined);

const calendarViewPeriodParam = z
  .enum(CALENDAR_VIEW_PERIODS)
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
  if (split <= 0 || split === value.length - 1) return undefined;
  const kind = calendarRecordKind.safeParse(value.slice(0, split));
  return kind.success
    ? { kind: kind.data, id: value.slice(split + 1) }
    : undefined;
}

const calendarRecordKind = entityCalendarItemKind.or(z.literal("event"));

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
  .catchall(urlStringParam);
export const calendarSearchDefaults = Object.fromEntries(
  Object.keys(calendarSearchSchema.shape).map((key) => [key, undefined]),
);
