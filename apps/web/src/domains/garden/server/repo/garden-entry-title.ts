import { type AnyColumn, eq, sql, type SQL } from "drizzle-orm";

import { calendarDaySql } from "~/server/db/computed/calendar-day";
import { outer, related } from "~/server/db/helpers/related";
import { gardenEntry, location } from "~/server/db/schema";

/** `"<Kind> · <day> · <location>"`: a garden entry has no name of its own. */
export const gardenEntryTitleSql = (
  source: Record<"kind" | "observedOn" | "locationId", AnyColumn> = gardenEntry,
): SQL<string> =>
  // includes-deleted: an entry keeps its location's name after the location is deleted.
  sql<string>`initcap(${outer(source.kind)}::text) || ' · ' || ${calendarDaySql(outer(source.observedOn))} || ' · ' || ${related(
    location,
    (l) => eq(l.id, outer(source.locationId)),
    { includeDeleted: true },
  ).value((l) => l.name)}`;
