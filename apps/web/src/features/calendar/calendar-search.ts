import {
  calendarSourceKind,
  type CalendarSourceKind,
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
export const calendarKinds: CalendarSourceKind[] = [
  ...calendarSourceKind.options,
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

/** Filter URL keys follow their source declarations. */
export const calendarSearchSchema = z
  .object({
    period: calendarViewPeriodParam,
    date: calendarDateParam,
    day: calendarDateParam,
  })
  .catchall(z.preprocess((value) => value, urlStringParam));
export const calendarSearchDefaults = Object.fromEntries(
  Object.keys(calendarSearchSchema.shape).map((key) => [key, undefined]),
);
