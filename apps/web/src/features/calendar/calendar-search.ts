import {
  entityCalendarItemKind,
  type EntityCalendarItemKind,
  entityCalendarSourceKind,
  type EntityCalendarSourceKind,
} from "@cubby/schemas/calendar-kinds";
import { multiFilterSpec } from "@cubby/schemas/entity-definitions/list-filters";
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
export const calendarKinds: EntityCalendarSourceKind[] = [
  ...entityCalendarSourceKind.options,
];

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
export type CalendarRecordRef = { kind: EntityCalendarItemKind; id: string };

export const formatCalendarRecord = (record: CalendarRecordRef) =>
  `${record.kind}:${record.id}`;

/** A `record` param back to its kind and id; anything else is no record. */
export function parseCalendarRecord(
  value: string | undefined,
): CalendarRecordRef | undefined {
  if (!value) return undefined;
  const split = value.indexOf(":");
  const kind = entityCalendarItemKind.safeParse(value.slice(0, split));
  const id = value.slice(split + 1);
  return split > 0 && kind.success && id ? { kind: kind.data, id } : undefined;
}

const calendarRecordParam = z
  .string()
  .refine((value) => parseCalendarRecord(value) !== undefined)
  .optional()
  .catch(undefined);

/** How the long periods shade their days (`?shade=`); absent is Events. */
const calendarShade = z.enum(["events", "spend", "cooking", "busyness"]);

/**
 * `day`, `record` and `shade` are declared here, never read as filters: the
 * catchall below treats every undeclared key as a source filter.
 */
export const calendarSearchSchema = z
  .object({
    period: calendarViewPeriodParam,
    date: calendarDateParam,
    day: calendarDateParam,
    record: calendarRecordParam,
    shade: calendarShade.optional().catch(undefined),
  })
  .catchall(z.preprocess((value) => value, urlStringParam));
export const calendarSearchDefaults = Object.fromEntries(
  Object.keys(calendarSearchSchema.shape).map((key) => [key, undefined]),
);
