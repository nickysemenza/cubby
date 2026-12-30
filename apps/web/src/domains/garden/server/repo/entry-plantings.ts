import { and, asc, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { entityLink, plant, planting } from "~/server/db/schema";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

export interface EntryPlantingLink {
  shortcode: string;
  plant: { name: string; gardenGuideKey: string | null } | null;
}

/**
 * Each entry's live planting links, sorted by planting shortcode for
 * `entryPlantingFields` and garden-entry embedding text. The planting itself
 * is not filtered by liveness: a link to a removed planting still names it, as
 * the relation read it before links moved to EntityLink.
 */
export async function loadEntryPlantings(
  db: Database | DrizzleTransaction,
  entryIds: readonly string[],
): Promise<Map<string, EntryPlantingLink[]>> {
  const out = new Map<string, EntryPlantingLink[]>();
  if (entryIds.length === 0) return out;
  const rows = await unwrapDb(db)
    .select({
      entryId: entityLink.fromEntityId,
      shortcode: planting.shortcode,
      plantName: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
    })
    .from(entityLink)
    .innerJoin(planting, eq(planting.id, entityLink.toEntityId))
    .leftJoin(plant, eq(plant.id, planting.plantId))
    .where(
      and(
        liveLinks("gardenEntryPlanting"),
        inArray(entityLink.fromEntityId, [...entryIds]),
      ),
    )
    .orderBy(asc(planting.shortcode));
  for (const row of rows) {
    let list = out.get(row.entryId);
    if (!list) {
      list = [];
      out.set(row.entryId, list);
    }
    list.push({
      shortcode: row.shortcode,
      plant:
        row.plantName === null
          ? null
          : { name: row.plantName, gardenGuideKey: row.gardenGuideKey },
    });
  }
  return out;
}
