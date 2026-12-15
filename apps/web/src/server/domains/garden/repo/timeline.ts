import type { EntityTimelineRow } from "@cubby/schemas/entity-timeline";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, gte, inArray, lte } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityLink, gardenEntry, plant, planting } from "~/server/db/schema";
import {
  expectedHarvestFor,
  guideBandMonthsFor,
  resolveGardenGuideKey,
  plantDisplayName,
} from "~/server/domains/plant/repo/windows";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { defaultTimelinePage } from "~/server/generic/entity-timeline/repo/default-timeline";
import type { EntityTimelineImplementation } from "~/server/generic/entity-timeline/service/contracts";

const pad2 = (value: number) => String(value).padStart(2, "0");
const lastDayOfMonth = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Plant-specific forecasts and seasonal reference bands for the page cohort. */
const plantingForecastRows = async (
  context: EntityKernelContext,
  plantingIds: readonly string[],
  window: TimelineWindow,
): Promise<EntityTimelineRow[]> => {
  if (plantingIds.length === 0) return [];
  const rows = await getDb(context.db)
    .select({
      shortcode: planting.shortcode,
      plantName: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
      status: planting.status,
      sowedOn: planting.sowedOn,
      transplantedOn: planting.transplantedOn,
      daysFromSowMin: plant.daysFromSowMin,
      daysFromSowMax: plant.daysFromSowMax,
      daysFromTransplantMin: plant.daysFromTransplantMin,
      daysFromTransplantMax: plant.daysFromTransplantMax,
    })
    .from(planting)
    .innerJoin(plant, eq(planting.plantId, plant.id))
    .where(
      and(
        inArray(
          planting.id,
          plantingIds.map((id) => parseEntityId("planting", id)),
        ),
        notDeleted(planting),
      ),
    );

  const year = Number(householdLocalDate().slice(0, 4));
  const out: EntityTimelineRow[] = [];
  for (const row of rows) {
    const key = resolveGardenGuideKey(row.gardenGuideKey);
    const id = parseShortcodeFor("planting", row.shortcode);
    const name = plantDisplayName(row.plantName, row.gardenGuideKey);
    const forecast = expectedHarvestFor({
      key,
      plant: row,
      sowedOn: row.sowedOn,
      transplantedOn: row.transplantedOn,
    });
    const first = forecast?.start ?? forecast?.end;
    const last = forecast?.end ?? forecast?.start;
    if (
      forecast &&
      first &&
      last &&
      (!window.from || last >= window.from) &&
      (!window.to || first <= window.to)
    ) {
      out.push({
        id: `harvest:${id}`,
        name: `Expected harvest · ${name} · ${forecast.summary}`,
        link: { entity: "planting", id },
        intervals:
          forecast.start && forecast.end
            ? [{ start: forecast.start, end: forecast.end, confident: false }]
            : [],
        markers:
          forecast.start && forecast.end
            ? []
            : [
                {
                  date: first,
                  kind: forecast.start
                    ? "Earliest harvest estimate"
                    : "Latest harvest estimate",
                },
              ],
      });
    }
    if (row.status === "finished") continue;
    const bands = guideBandMonthsFor(key);
    for (const method of ["sow", "transplant"] as const) {
      const months = bands[method];
      if (!months || months.length === 0) continue;
      const min = Math.min(...months);
      const max = Math.max(...months);
      const start = `${year}-${pad2(min)}-01`;
      const end = `${year}-${pad2(max)}-${pad2(lastDayOfMonth(year, max))}`;
      if (
        (window.from && end < window.from) ||
        (window.to && start > window.to)
      )
        continue;
      out.push({
        id: `guide-${method}:${id}`,
        name: `Recommended ${method} · ${name}`,
        // The synthetic id keeps sow and transplant rows independently stable;
        // navigation still belongs to the live planting record.
        link: { entity: "planting", id },
        imageUrl: null,
        intervals: [
          {
            start,
            end,
            confident: false,
          },
        ],
        markers: [],
      });
    }
  }
  return out;
};

type TimelineWindow = Parameters<
  EntityTimelineImplementation<"planting">
>[1]["window"];

const recordedHarvestRows = async (
  context: EntityKernelContext,
  plantingIds: readonly string[],
  window: TimelineWindow,
): Promise<EntityTimelineRow[]> => {
  if (plantingIds.length === 0) return [];
  const rows = await getDb(context.db)
    .select({
      plantingCode: planting.shortcode,
      plantName: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
      date: gardenEntry.observedOn,
      entryCode: gardenEntry.shortcode,
    })
    .from(entityLink)
    .innerJoin(gardenEntry, eq(gardenEntry.id, entityLink.fromEntityId))
    .innerJoin(planting, eq(planting.id, entityLink.toEntityId))
    .innerJoin(plant, eq(plant.id, planting.plantId))
    .where(
      and(
        liveLinks("gardenEntryPlanting"),
        inArray(
          entityLink.toEntityId,
          plantingIds.map((id) => parseEntityId("planting", id)),
        ),
        notDeleted(gardenEntry),
        eq(gardenEntry.kind, "harvest"),
        window.from ? gte(gardenEntry.observedOn, window.from) : undefined,
        window.to ? lte(gardenEntry.observedOn, window.to) : undefined,
      ),
    );
  const out = new Map<string, EntityTimelineRow>();
  for (const row of rows) {
    let group = out.get(row.plantingCode);
    if (!group) {
      group = {
        id: `recorded-harvest:${row.plantingCode}`,
        name: `Recorded harvests · ${plantDisplayName(row.plantName, row.gardenGuideKey)}`,
        link: {
          entity: "planting",
          id: parseShortcodeFor("planting", row.plantingCode),
        },
        intervals: [],
        markers: [],
      };
      out.set(row.plantingCode, group);
    }
    group.markers.push({
      date: row.date,
      kind: "Recorded harvest",
      link: {
        entity: "gardenEntry",
        id: parseShortcodeFor("gardenEntry", row.entryCode),
      },
    });
  }
  return [...out.values()];
};

/** Extend the default planting lifecycle with harvest evidence and guide bands. */
export const plantingTimeline: EntityTimelineImplementation<
  "planting"
> = async (context, input, read) => {
  const { out: base, recordIds } = await defaultTimelinePage(
    context,
    input,
    read,
  );
  const { window } = input;
  const [bands, harvests] = await Promise.all([
    plantingForecastRows(context, recordIds, window),
    recordedHarvestRows(context, recordIds, window),
  ]);
  const additional = [...bands, ...harvests];
  if (additional.length === 0) return base;
  const dates = [
    ...(base.extent ? [base.extent.from, base.extent.to] : []),
    ...additional.flatMap((row) => [
      ...row.intervals.flatMap(({ start, end }) => [
        window.from && start < window.from ? window.from : start,
        window.to && end && end > window.to ? window.to : (end ?? start),
      ]),
      ...row.markers.map(({ date }) => date),
    ]),
  ].sort();
  return {
    ...base,
    rows: [...(base.rows ?? []), ...additional],
    extent: { from: dates[0]!, to: dates.at(-1)! },
  };
};
