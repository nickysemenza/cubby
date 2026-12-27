import type {
  CalendarPlantingMilestone,
  CalendarPlantingSeason,
  CalendarRangeInput,
} from "@cubby/schemas/calendar";
import { calendarSourceMatches } from "@cubby/schemas/calendar";
import type { RawCalendarItem as CalendarItem } from "@cubby/schemas/calendar-raw-read";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { AnyColumn, SQL } from "drizzle-orm";
import {
  and,
  asc,
  eq,
  gte,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { plantingDisplayName } from "~/domains/garden/server/repo/garden";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { location, plant, planting } from "~/server/db/schema";

/** The planting lifecycle's milestone date columns, in the order they occur.
 * Shared by the "any milestone falls in range" read predicate and by
 * `mapPlantingItems`'s per-milestone emission. */
const MILESTONE_COLUMNS = {
  sowed: planting.sowedOn,
  planned_transplant: planting.plannedTransplantOn,
  transplanted: planting.transplantedOn,
  finished: planting.finishedOn,
} as const satisfies Record<CalendarPlantingMilestone, AnyColumn>;

// SAFETY: `Object.keys` only widens to `string[]` — the keys are exactly
// `MILESTONE_COLUMNS`'s own, which the `satisfies` above already ties to
// `CalendarPlantingMilestone`.
const MILESTONES = Object.keys(
  MILESTONE_COLUMNS,
) as CalendarPlantingMilestone[];

const milestoneInRange = (input: CalendarRangeInput, endInclusive: string) =>
  or(
    ...MILESTONES.map((milestone) =>
      and(
        isNotNull(MILESTONE_COLUMNS[milestone]),
        gte(MILESTONE_COLUMNS[milestone], input.startDate),
        lte(MILESTONE_COLUMNS[milestone], endInclusive),
      ),
    ),
  );

const noMilestone = () =>
  and(...MILESTONES.map((milestone) => isNull(MILESTONE_COLUMNS[milestone])));

/**
 * One bounded read of every planting with at least one lifecycle milestone
 * (`sowedOn`/`transplantedOn`/`finishedOn`) inside the queried range. A row
 * can carry more than one in-range milestone (e.g. sowed AND
 * transplanted this month) — `mapPlantingItems` is what turns each populated,
 * in-range date into its own item.
 */
export const loadCalendarPlantings = async (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  sourceCondition?: SQL,
  page?: { limit: number; offset: number },
) => {
  if (!calendarSourceMatches("planting", input)) {
    return [];
  }
  const query = getDb(db)
    .select({
      shortcode: planting.shortcode,
      plantShortcode: plant.shortcode,
      plantName: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
      locationShortcode: location.shortcode,
      locationName: location.name,
      plannedWindow: planting.plannedWindow,
      sowedOn: planting.sowedOn,
      plannedTransplantOn: planting.plannedTransplantOn,
      transplantedOn: planting.transplantedOn,
      finishedOn: planting.finishedOn,
    })
    .from(planting)
    .innerJoin(plant, eq(planting.plantId, plant.id))
    .leftJoin(location, eq(planting.locationId, location.id))
    .where(
      and(
        notDeleted(planting),
        milestoneInRange(input, endInclusive),
        sourceCondition,
      ),
    )
    .orderBy(asc(planting.id));
  return page ? await query.limit(page.limit).offset(page.offset) : await query;
};

/** The Schedule includes fully undated Plantings in every visible window. */
export const loadSchedulePlantingIds = (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  sourceCondition?: SQL,
) =>
  getDb(db)
    .select({ id: planting.id })
    .from(planting)
    .where(
      and(
        notDeleted(planting),
        or(milestoneInRange(input, endInclusive), noMilestone()),
        sourceCondition,
      ),
    );

/** A season starts when the planting was sown, or transplanted if never sown here. */
const seasonStart = sql<string>`coalesce(${planting.sowedOn}, ${planting.transplantedOn})`;

/** A season overlaps the range: started by its last day, and not finished
 * before its first. No finish date means still in the ground, unless the
 * status already says finished. Shared by season bars and the timeline. */
const seasonOverlaps = (input: CalendarRangeInput, endInclusive: string) =>
  and(
    lte(seasonStart, endInclusive),
    or(
      gte(planting.finishedOn, input.startDate),
      and(isNull(planting.finishedOn), ne(planting.status, "finished")),
    ),
  );

/**
 * The Schedule timeline's Plantings: a milestone in the range, a season that
 * straddles it with no milestone inside, or no date at all. Only the fields
 * the timeline lays out, mapped to its row shape.
 */
export const loadTimelinePlantings = async (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  sourceCondition?: SQL,
) => {
  const rows = await getDb(db)
    .select({
      status: planting.status,
      shortcode: planting.shortcode,
      plantShortcode: plant.shortcode,
      plantName: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
      locationShortcode: location.shortcode,
      locationName: location.name,
      plannedWindow: planting.plannedWindow,
      sowedOn: planting.sowedOn,
      plannedTransplantOn: planting.plannedTransplantOn,
      transplantedOn: planting.transplantedOn,
      finishedOn: planting.finishedOn,
    })
    .from(planting)
    .innerJoin(plant, eq(planting.plantId, plant.id))
    .leftJoin(location, eq(planting.locationId, location.id))
    .where(
      and(
        notDeleted(planting),
        or(
          milestoneInRange(input, endInclusive),
          seasonOverlaps(input, endInclusive),
          noMilestone(),
        ),
        sourceCondition,
      ),
    );
  return rows.map((row) => ({
    finished: row.status === "finished",
    id: parseShortcodeFor("planting", row.shortcode),
    displayName: plantingDisplayName({
      name: row.plantName,
      gardenGuideKey: row.gardenGuideKey,
    }),
    locationName: row.locationName,
    plannedWindow: row.plannedWindow,
    season:
      row.sowedOn === null && row.finishedOn === null
        ? null
        : { start: row.sowedOn, end: row.finishedOn },
    plannedTransplantOn: row.plannedTransplantOn,
    transplantedOn: row.transplantedOn,
  }));
};

/** Row shape `mapPlantingItems` maps from — kept structural (not tied to the
 * query builder's inferred type) so it doubles as a pure unit-test fixture
 * shape with no database dependency. */
export interface CalendarPlantingRow {
  shortcode: string;
  plantShortcode?: string | null;
  plantName: string;
  gardenGuideKey: string | null;
  locationShortcode?: string | null;
  locationName: string | null;
  plannedWindow: string | null;
  sowedOn: string | null;
  plannedTransplantOn?: string | null;
  transplantedOn: string | null;
  finishedOn: string | null;
}

const MILESTONE_DATE = {
  sowed: "sowedOn",
  planned_transplant: "plannedTransplantOn",
  transplanted: "transplantedOn",
  finished: "finishedOn",
} satisfies Record<CalendarPlantingMilestone, keyof CalendarPlantingRow>;

/**
 * One `CalendarItem` per populated, in-range milestone — a planting sowed and
 * transplanted within the same queried range emits two items. An open
 * `plannedTransplantOn` date emits as a dated commitment until `transplantedOn`
 * is recorded. Re-checks each milestone against `input`'s range independently
 * of how the row was fetched, so a milestone outside the range (even on an
 * in-range row) is skipped rather than emitted.
 */
export const mapPlantingItems = (
  rows: readonly CalendarPlantingRow[],
  input: Pick<CalendarRangeInput, "startDate" | "endDateExclusive">,
): CalendarItem[] =>
  rows.flatMap((row) =>
    MILESTONES.flatMap((milestone) => {
      if (milestone === "planned_transplant" && row.transplantedOn) {
        return [];
      }
      const date = row[MILESTONE_DATE[milestone]];
      if (!date || date < input.startDate || date >= input.endDateExclusive) {
        return [];
      }
      return [
        {
          kind: "planting" as const,
          displayImages: [],
          id: parseShortcodeFor("planting", row.shortcode),
          milestone,
          title: plantingDisplayName({
            name: row.plantName,
            gardenGuideKey: row.gardenGuideKey,
          }),
          plantId: row.plantShortcode
            ? parseShortcodeFor("plant", row.plantShortcode)
            : null,
          locationId: row.locationShortcode
            ? parseShortcodeFor("location", row.locationShortcode)
            : null,
          locationName: row.locationName,
          plannedWindow: row.plannedWindow,
          startDate: date,
          endDateExclusive: shiftPlainDate(date, 1),
          interaction: "read-only" as const,
        },
      ];
    }),
  );

/**
 * Every planting whose season overlaps the queried range, milestone in range
 * or not: it started on or before the last day and has not finished before the
 * first. A planting with no finish date is still in the ground, so it overlaps
 * every window after its start, unless its status already says finished, where
 * the missing date means the end is unknown rather than open.
 */
export const loadCalendarPlantingSeasons = (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  sourceCondition?: SQL,
) =>
  getDb(db)
    .select({
      shortcode: planting.shortcode,
      plantShortcode: plant.shortcode,
      plantName: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
      locationShortcode: location.shortcode,
      locationName: location.name,
      startDate: seasonStart,
      finishedOn: planting.finishedOn,
    })
    .from(planting)
    .innerJoin(plant, eq(planting.plantId, plant.id))
    .leftJoin(location, eq(planting.locationId, location.id))
    .where(
      and(
        notDeleted(planting),
        seasonOverlaps(input, endInclusive),
        sourceCondition,
      ),
    )
    .orderBy(asc(seasonStart), asc(planting.id));

/** Row shape `mapPlantingSeasons` maps from; structural, as `CalendarPlantingRow` is. */
export interface CalendarPlantingSeasonRow {
  shortcode: string;
  plantName: string;
  gardenGuideKey: string | null;
  locationName: string | null;
  startDate: string | null;
  finishedOn: string | null;
}

/**
 * Seasons keep their true dates; the client clips the bar to what it draws.
 * With no finish date the season is `openEnded` and ends where the window
 * does. A finish before the start is a data error and draws nothing.
 */
export const mapPlantingSeasons = (
  rows: readonly CalendarPlantingSeasonRow[],
  input: Pick<CalendarRangeInput, "startDate" | "endDateExclusive">,
): CalendarPlantingSeason[] =>
  rows.flatMap((row) => {
    const { startDate, finishedOn } = row;
    if (
      !startDate ||
      startDate >= input.endDateExclusive ||
      (finishedOn !== null &&
        (finishedOn < startDate || finishedOn < input.startDate))
    ) {
      return [];
    }
    return [
      {
        id: parseShortcodeFor("planting", row.shortcode),
        title: plantingDisplayName({
          name: row.plantName,
          gardenGuideKey: row.gardenGuideKey,
        }),
        locationName: row.locationName,
        startDate,
        endDateExclusive:
          finishedOn === null
            ? input.endDateExclusive
            : shiftPlainDate(finishedOn, 1),
        openEnded: finishedOn === null,
      },
    ];
  });
