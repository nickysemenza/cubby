import type { EntityLinkKind } from "@cubby/schemas/entity-link-catalog";
import {
  rawGardenEntryOut,
  rawGardenEntryListItemOut,
} from "@cubby/schemas/garden-entry-raw-read";
import {
  parseEntityId,
  parseShortcodeFor,
  type PlantingId,
} from "@cubby/schemas/identifiers";
import {
  rawPlantingOut,
  rawPlantingListItemOut,
} from "@cubby/schemas/planting-raw-read";
import { isPlantingSourceFeature } from "@cubby/schemas/product-category-relations";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  type EntryPlantingLink,
  loadEntryPlantings,
} from "~/domains/garden/server/repo/entry-plantings";
import { gardenEntryTitleSql } from "~/domains/garden/server/repo/garden-entry-title";
import { gardenEntrySearch } from "~/domains/garden/server/repo/search-read-garden-entry";
import { plantingSearch } from "~/domains/garden/server/repo/search-read-planting";
import {
  expectedHarvestFor,
  guideWindowsFor,
  plantingDisplayName,
  plantTitleSql,
  resolveGardenGuideKey,
} from "~/domains/plant/server/repo/windows";
import { getCategoryFeature } from "~/domains/product-category/server/repo/product-category";
import { gardenEntryRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.gardenEntry.gen";
import { plantingRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.planting.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { gardenEntry, plant, planting, product } from "~/server/db/schema";
import {
  createEntityCrud,
  type WriteRules,
  writerResult,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { linkRelations } from "~/server/generic/entity-links/repo/entity-links";
import {
  galleryReads,
  namedReferences,
} from "~/server/generic/list/repo/declared-reads";
import { listScaffold } from "~/server/generic/list/repo/list";

type GardenDb = Database | DrizzleTransaction;

/** Keep garden source links semantic without introducing a Product subtype. */
const plantingRules: WriteRules<typeof planting.$inferSelect> = {
  check: async (tx, id, values) => {
    if (values.plantId === undefined && values.sourceProductId === undefined)
      return;
    const [saved] = await tx
      .select({
        plantId: planting.plantId,
        sourceProductId: planting.sourceProductId,
      })
      .from(planting)
      .where(eq(planting.id, parseEntityId("planting", id)));
    if (!saved?.sourceProductId) return;
    const [source] = await tx
      .select({
        categoryId: product.categoryId,
        growsPlantId: product.growsPlantId,
      })
      .from(product)
      .where(and(eq(product.id, saved.sourceProductId), notDeleted(product)))
      // A Product update checks dependent plantings after updating its row.
      .for("share");
    if (!source)
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        "The selected planting source Product no longer exists.",
      );
    if (
      !isPlantingSourceFeature(await getCategoryFeature(tx, source.categoryId))
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A planting source Product must be a garden product, not a food Product. Choose a garden Product or change the Product category before using it as a planting source.",
      );
    if (source.growsPlantId && source.growsPlantId !== saved.plantId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The planting source Product grows a different plant.",
      );
  },
};

/** What a planting's guide windows and expected harvest read from its plant. */
const loadPlantFacts = async (db: GardenDb, ids: readonly string[]) =>
  new Map(
    (
      await unwrapDb(db)
        .select({
          id: planting.id,
          gardenGuideKey: plant.gardenGuideKey,
          daysFromSowMin: plant.daysFromSowMin,
          daysFromSowMax: plant.daysFromSowMax,
          daysFromTransplantMin: plant.daysFromTransplantMin,
          daysFromTransplantMax: plant.daysFromTransplantMax,
        })
        .from(planting)
        .innerJoin(plant, eq(plant.id, planting.plantId))
        .where(
          inArray(
            planting.id,
            ids.map((id) => parseEntityId("planting", id)),
          ),
        )
    ).map((row) => [row.id, row] as const),
  );

type PlantFacts = NonNullable<
  ReturnType<Awaited<ReturnType<typeof loadPlantFacts>>["get"]>
>;

const plantingDerivedFields = (
  row: typeof planting.$inferSelect,
  plantFacts: PlantFacts | undefined,
) => {
  const gardenGuideKey = resolveGardenGuideKey(plantFacts?.gardenGuideKey);
  const { sow, transplant } = guideWindowsFor(gardenGuideKey);
  const harvest = expectedHarvestFor({
    key: gardenGuideKey,
    plant: plantFacts ?? null,
    sowedOn: row.sowedOn,
    transplantedOn: row.transplantedOn,
  });
  return {
    guideSowWindow: sow,
    guideTransplantWindow: transplant,
    expectedHarvestStart: harvest?.start ?? null,
    expectedHarvestEnd: harvest?.end ?? null,
    expectedHarvest: harvest?.summary ?? null,
  };
};

const entryPlantingFields = (links: readonly EntryPlantingLink[]) => {
  const plantings = [...links]
    .sort((left, right) => left.shortcode.localeCompare(right.shortcode))
    .map((linked) => ({
      id: parseShortcodeFor("planting", linked.shortcode),
      name: plantingDisplayName(linked.plant),
    }));
  return {
    plantingIds: plantings.map((linked) => linked.id),
    plantings,
  };
};

export const plantingScaffold = listScaffold("planting", planting, {
  readSchema: plantingRepositoryReadSchema,
  derived: {
    activeSpan: [
      sql`COALESCE(${planting.sowedOn}, ${planting.transplantedOn}, ${householdDaySql(planting.createdAt)})`,
      sql`${planting.finishedOn}`,
    ],
  },
  read: {
    columns: {
      // includes-deleted: a planting's displayName retains its plant's name after soft-delete.
      displayName: sql<string>`COALESCE(${related(
        plant,
        (p) => eq(p.id, outer(planting.plantId)),
        { includeDeleted: true },
      ).value((p) =>
        plantTitleSql(p.name, p.gardenGuideKey),
      )}, 'Unknown plant')`,
    },
    search: plantingSearch,
    media: true,
    references: namedReferences("planting", rawPlantingListItemOut),
    bindings: (bind) => [
      bind
        .ids(({ db, ids }) => loadPlantFacts(db, ids))
        .fields(
          rawPlantingListItemOut.pick({
            guideSowWindow: true,
            guideTransplantWindow: true,
            expectedHarvestStart: true,
            expectedHarvestEnd: true,
            expectedHarvest: true,
          }),
          (row, loaded) => plantingDerivedFields(row, loaded.get(row.id)),
        ),
    ],
  },
});

const plantings = createEntityCrud({
  entity: "planting",
  table: planting,
  scaffold: plantingScaffold,
  output: rawPlantingOut,
  lock: true,
  rules: plantingRules,
  toUpdate: buildPartialUpdateValues<
    Awaited<ReturnType<typeof ENTITY_STORED_WRITES.planting.update>>["data"]
  >,
});
export const createPlanting = plantings.createWriter(
  ENTITY_STORED_WRITES.planting.create,
  (output) => output,
);
export const updatePlanting = plantings.updateWriter(
  ENTITY_STORED_WRITES.planting.update,
  writerResult,
);
/** Live Plantings by internal id in one batched read; missing ids are omitted. */
export const readPlantingsByIds = async (db: GardenDb, ids: PlantingId[]) =>
  (await plantingScaffold.getByIds(db, ids)).data.map((row) =>
    rawPlantingOut.parse(row),
  );

const JOURNAL_LINK: EntityLinkKind = "gardenEntryPlanting";

export const gardenEntryScaffold = listScaffold("gardenEntry", gardenEntry, {
  readSchema: gardenEntryRepositoryReadSchema,
  rows: {
    /**
     * A planting's journal always includes its direct live associations. A
     * whole-area entry joins only when it has no live planting associations
     * and was observed at the planting's current location within the
     * planting's own active window.
     */
    journalPlantings: sql`SELECT journal_link."fromEntityId" AS "owner", journal_link."toEntityId" AS "planting"
      FROM "EntityLink" journal_link
      WHERE journal_link."kind" = ${JOURNAL_LINK} AND ${notDeleted("journal_link")}
      UNION ALL
      SELECT entry."id", journal_planting."id"
      FROM "GardenEntry" entry
      JOIN "Planting" journal_planting ON journal_planting."locationId" = entry."locationId"
        AND ${notDeleted("journal_planting")}
        AND entry."observedOn" >= COALESCE(journal_planting."sowedOn", journal_planting."transplantedOn", ${householdDaySql(sql`journal_planting."createdAt"`)})
        AND (journal_planting."finishedOn" IS NULL OR entry."observedOn" <= journal_planting."finishedOn")
      WHERE NOT EXISTS (
        SELECT 1 FROM "EntityLink" whole_area_link
        WHERE whole_area_link."fromEntityId" = entry."id"
          AND whole_area_link."kind" = ${JOURNAL_LINK}
          AND ${notDeleted("whole_area_link")}
      )`,
  },
  read: {
    columns: { displayName: gardenEntryTitleSql() },
    search: gardenEntrySearch,
    // `createdAt desc` is a deliberate stable tiebreak — a `tieBreaker`, not
    // a `resolve` special-case, so it can't swallow a second user-requested
    // sort (see `buildOrderBy`'s doc comment).
    tieBreaker: desc(gardenEntry.createdAt),
    media: true,
    references: namedReferences("gardenEntry", rawGardenEntryListItemOut),
    bindings: (bind) => [
      bind
        .ids(({ db, ids }) => loadEntryPlantings(db, ids))
        .fields(
          rawGardenEntryListItemOut.pick({
            plantingIds: true,
            plantings: true,
          }),
          (row, loaded) => entryPlantingFields(loaded.get(row.id) ?? []),
        ),
      galleryReads(bind, rawGardenEntryListItemOut),
    ],
  },
});

const entries = createEntityCrud({
  entity: "gardenEntry",
  table: gardenEntry,
  scaffold: gardenEntryScaffold,
  output: rawGardenEntryOut,
  // Two full-set replacements of one entry's plantings must not interleave.
  lock: true,
  unknownImages: "refuse",
  toUpdate: ({
    plantingIds: _links,
    ...columns
  }: Awaited<
    ReturnType<typeof ENTITY_STORED_WRITES.gardenEntry.update>
  >["data"]) => buildPartialUpdateValues(columns),
  relations: linkRelations("plantingIds", JOURNAL_LINK),
});
export const createGardenEntry = entries.createWriter(
  ENTITY_STORED_WRITES.gardenEntry.create,
  (output) => output,
);
export const updateGardenEntry = entries.updateWriter(
  ENTITY_STORED_WRITES.gardenEntry.update,
  writerResult,
);
