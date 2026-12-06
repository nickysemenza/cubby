import {
  calendarSources,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { z } from "zod";

import { urlStringParam } from "~/lib/search-params";

export const calendarDateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .catch(undefined);

export const calendarPeriodParam = z
  .enum(["month", "fortnight", "week"])
  .optional()
  .catch(undefined);

const calendarViewPeriodParam = z
  .enum([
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

// SAFETY: calendarSources is exhaustive over the CalendarSourceKind union.
// Lives here, not beside the filter specs, because the route's eager
// `beforeLoad` reads it and the specs module pulls in React and filter UI.
export const calendarKinds = Object.keys(
  calendarSources,
) as CalendarSourceKind[];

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
