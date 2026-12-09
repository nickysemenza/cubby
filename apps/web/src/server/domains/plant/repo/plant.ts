import type { ActorContext } from "@cubby/schemas/context";
import { plantRawOut as rawPlantOut } from "@cubby/schemas/entity-contracts/plant";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { PlantShortcode } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  type ResolvePlantsInput,
  type ResolvePlantsOutput,
} from "@cubby/schemas/plant";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";

import { plantRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.plant.gen";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  buildPartialUpdateValues,
  mapImages,
} from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import { plant } from "~/server/db/schema";
import { plantSearch } from "~/server/domains/plant/repo/search-read-plant";
import {
  guideWindowsFor,
  plantDisplayName,
  plantRoutesFor,
  resolveGardenGuideKey,
} from "~/server/domains/plant/repo/windows";
import { createEntityCrud } from "~/server/entity-kernel/repo/repository";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { DECLARED_EDGE_MERGE_POLICIES } from "~/server/generated/declared-edges.gen";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { listScaffold } from "~/server/generic/list/repo/list";
import { type ListReadOptions } from "~/server/generic/list/repo/list-projection";
import {
  finalizeMerge,
  mergeNotes,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";

type PlantRow = typeof plant.$inferSelect;

const plantReadOptions = {
  bindings: (bind) => [
    bind
      .ids(
        async ({ db, ids }) =>
          new Map(
            (
              await getRelationalDb(db).query.plant.findMany({
                where: {
                  RAW: (table: PgTable) =>
                    relationalSql(
                      table,
                      inArray(
                        plant.id,
                        ids.map((id) => parseEntityId("plant", id)),
                      ),
                    ),
                },
                columns: { id: true },
                with: {
                  images: {
                    orderBy: (t) => [
                      asc(t.sortOrder),
                      asc(t.createdAt),
                      asc(t.id),
                    ],
                    with: { image: true },
                  },
                },
              })
            ).map((row) => [row.id, row]),
          ),
      )
      .fields(rawPlantOut.pick({ images: true }), (row, loaded) => ({
        images: mapImages(loaded.get(row.id)?.images ?? []),
      })),
    bind(
      rawPlantOut.pick({ gardenGuideKey: true, displayName: true }),
      (row) => ({
        gardenGuideKey: resolveGardenGuideKey(row.gardenGuideKey),
        displayName: plantDisplayName(row.name, row.gardenGuideKey),
      }),
    ),
    bind(
      rawPlantOut.pick({
        guideSowWindow: true,
        guideTransplantWindow: true,
        routes: true,
      }),
      (row) => {
        const key = resolveGardenGuideKey(row.gardenGuideKey);
        const windows = guideWindowsFor(key);
        return {
          guideSowWindow: windows.sow,
          guideTransplantWindow: windows.transplant,
          routes: plantRoutesFor(key, Number(householdLocalDate().slice(5, 7))),
        };
      },
    ),
  ],
} satisfies ListReadOptions<PlantRow>;
export const plantScaffold = listScaffold("plant", plant, {
  readSchema: plantRepositoryReadSchema,
  read: {
    ...plantReadOptions,
    title: sql`${plant.name}`,
    search: plantSearch,
  },
});

const plantCrud = createEntityCrud({
  table: plant,
  entity: "plant",
  scaffold: plantScaffold,
  output: rawPlantOut,
  toUpdate: (
    data: Awaited<ReturnType<typeof ENTITY_STORED_WRITES.plant.update>>["data"],
  ) => buildPartialUpdateValues(data),
  auditUpdateFields: [...entityFieldModels.plant.audit],
});

/** One live Plant by public code, or null. */
export const readPlant = plantCrud.getByShortcode;

export const createPlant = plantCrud.createWriter(
  ENTITY_STORED_WRITES.plant.create,
  (output, entityId) => ({ output, entityId }),
);

export const updatePlant = plantCrud.updateWriter(
  ENTITY_STORED_WRITES.plant.update,
  (output, entityId) => ({ output, entityId }),
);

export async function mergePlants(
  db: Database,
  input: { keepId: PlantShortcode; mergeIds: PlantShortcode[] },
  actor: ActorContext,
) {
  const { keepId, loserIds } = await resolveMergeTargets(db, {
    entity: "plant",
    ...input,
  });
  return withTransaction(db, async (tx) => {
    await enterRemovalGate(tx);
    const rows = await tx
      .select({ id: plant.id, notes: plant.notes })
      .from(plant)
      .where(inArray(plant.id, [keepId, ...loserIds]))
      .orderBy(plant.id)
      .for("update");
    const previousNotes = rows.find((row) => row.id === keepId)?.notes ?? null;
    const notes = mergeNotes(
      previousNotes,
      ...loserIds.map((id) => rows.find((row) => row.id === id)?.notes),
    );
    await tx.update(plant).set({ notes }).where(eq(plant.id, keepId));
    const repointed = await applyMergePolicy(tx, {
      entity: "plant",
      policy: DECLARED_EDGE_MERGE_POLICIES.plant,
      keepId,
      loserIds,
      liveOnly: false,
    });
    const { removed } = await finalizeMerge(tx, {
      entity: "plant",
      table: plant,
      keepId,
      loserIds,
      removal: "soft",
      actor,
      survivorChanges: {
        mergedFrom: { from: null, to: loserIds },
        ...(notes !== previousNotes
          ? { notes: { from: previousNotes, to: notes } }
          : {}),
      },
    });
    return {
      mergeSummary: {
        deletedIds: uniq(input.mergeIds),
        merged: removed,
        plantingEdgesRepointed: repointed["Planting.plantId"] ?? 0,
        productEdgesRepointed: repointed["Product.growsPlantId"] ?? 0,
      },
    };
  });
}

/**
 * Shim over the kernel `resolve` capability kept for the MCP tools; remove
 * once they call `resolveEntity`. Resolves each `{ name, gardenGuideKey?,
 * ingredientName? }` within its crop (any crop when none is given) and
 * creates the misses; `ingredientName` only fills a created Plant's
 * informational ingredient link, resolving or creating that Ingredient.
 */
export async function resolveOrCreatePlants(
  db: Database,
  input: ResolvePlantsInput,
  actor: ActorContext,
): Promise<ResolvePlantsOutput> {
  return withTransaction(db, async (tx) => {
    const resolved = await resolveNames(
      tx,
      "plant",
      input.plants.map((wanted) => ({
        name: wanted.name,
        where:
          wanted.gardenGuideKey === undefined
            ? undefined
            : { gardenGuideKey: wanted.gardenGuideKey },
        values: async () => ({
          gardenGuideKey: wanted.gardenGuideKey ?? null,
          ingredientId: wanted.ingredientName
            ? ((
                await resolveNames(
                  tx,
                  "ingredient",
                  [{ name: wanted.ingredientName }],
                  { create: true, actor },
                )
              )[0]?.row?.id ?? null)
            : null,
        }),
      })),
      { create: true, actor },
    );
    return {
      plants: resolved.map(({ row }, index) => {
        if (!row) throw new Error("A creating resolve returned no plant");
        return {
          name: input.plants[index]?.name ?? row.name,
          id: parseShortcodeFor("plant", row.shortcode),
          created: row.created,
        };
      }),
    };
  });
}
