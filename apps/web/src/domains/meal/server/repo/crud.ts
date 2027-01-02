import type { ActorContext } from "@cubby/schemas/context";
import type {
  MealCreateInput,
  MealUpdateInput,
} from "@cubby/schemas/entity-contracts/meal";
import type {
  MealId,
  MealRecipeId,
  RecipeId,
  PlaceId,
  SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { MealRecipeInput } from "@cubby/schemas/meal";
import { mealTypeValues } from "@cubby/schemas/meal-classification";
import {
  rawMealList,
  rawMealOutput,
  type RawMealOutput,
  type RawUpcomingMealSummary,
} from "@cubby/schemas/meal-raw-read";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { syncEntityImages } from "~/domains/image/server/repo/entity-image-sync";
import { mealSearch } from "~/domains/meal/server/repo/search-read-meal";
import {
  lockMealPlace,
  resolveOrCreateRestaurantPlace,
} from "~/domains/place/server/repo/place";
import {
  getRecipesForCosting,
  getSubRecipeClosure,
} from "~/domains/recipe/server/repo/crud";
import { mealRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.meal.gen";
import {
  hasRecipeProductChoices,
  newRecipeProductChoices,
  recipeProductChoiceFits,
  resolveRecipeDecisions,
  hasNutritionAffectingDecisions,
} from "~/lib/recipe-decisions";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  associateUploadedImages,
  galleryBinding,
  insertAndReturn,
  updateLiveAndReturn,
} from "~/server/db/helpers/crud";
import { effectiveMealRecipeCostSql } from "~/server/db/helpers/meal-recipe-totals";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import {
  ingredient,
  meal,
  mealRecipe,
  mealRecipePortion,
  product,
  recipe,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  readMutationById,
  type MutationReceipt,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { requestDerivedCatchUp } from "~/server/generic/derived/repo/rebuild";
import { galleryReads } from "~/server/generic/list/repo/declared-reads";
import { listScaffold } from "~/server/generic/list/repo/list";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveAllPresent,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { decisionTotalsColumnsFor } from "./decision-totals";
import { loadMealFoodEntriesByMealIds, mapMealFoodEntryRow } from "./food";
import {
  rollupMealTotals,
  mealRecipeFields,
  mealTotalsFields,
} from "./helpers";
import { mealTitleSql } from "./meal-title";
import {
  mealChargeAmount,
  readMealChargeLinks,
  requireMealCharge,
  resolveMealChargeId,
} from "./photo-shelf-context";

async function validateRecipeProductChoices(
  tx: DrizzleTransaction,
  entries: readonly {
    recipeId: RecipeId;
    decisions?: RecipeDecisions | null;
    previous?: RecipeDecisions | null;
  }[],
) {
  const withDecisions = entries.filter(
    ({ decisions }) => decisions != null && Object.keys(decisions).length > 0,
  );
  if (withDecisions.length === 0) return;

  const db = databaseForTransaction(tx);
  const rootRecipeIds = [...new Set(withDecisions.map((e) => e.recipeId))];
  // Fence against concurrent recipe structure edits / Undo: lock the recipe
  // graph FOR SHARE in deterministic ID order, re-read, and lock any newly
  // discovered sub-recipes before validating.
  const lockedGraphIds = new Set<RecipeId>();
  let roots = await getRecipesForCosting(db, rootRecipeIds);
  let closure = await getSubRecipeClosure(db, roots);
  for (;;) {
    const missing = [
      ...new Set([
        ...rootRecipeIds,
        ...roots.map((r) => r.internalId),
        ...Object.values(closure).map((r) => r.internalId),
      ]),
    ]
      .filter((id) => !lockedGraphIds.has(id))
      .sort((a, b) => a.localeCompare(b));
    if (missing.length === 0) break;
    await tx
      .select({ id: recipe.id })
      .from(recipe)
      .where(and(inArray(recipe.id, missing), notDeleted(recipe)))
      .orderBy(asc(recipe.id))
      .for("share");
    for (const id of missing) lockedGraphIds.add(id);
    roots = await getRecipesForCosting(db, rootRecipeIds);
    closure = await getSubRecipeClosure(db, roots);
  }
  const recipesById = new Map(roots.map((root) => [root.internalId, root]));

  // Resolve each entry once against the locked graph, verifying every new or
  // changed decision path and option index, and collecting product choices.
  const resolvedEntries = withDecisions.map(
    ({ recipeId, decisions, previous }) => {
      const root = recipesById.get(recipeId);
      if (!root) throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
      const { resolvedByPath } = resolveRecipeDecisions(
        root,
        closure,
        decisions,
      );
      for (const [path, entry] of Object.entries(decisions ?? {})) {
        if (isEqual(previous?.[path], entry)) continue;
        const resolved = resolvedByPath.get(path);
        if (
          !resolved ||
          (typeof entry.optionIndex === "number" &&
            entry.substituteIngredientId === undefined &&
            resolved.activeOptionIndex !== entry.optionIndex)
        ) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "This recipe changed. Reload the meal before saving preparation choices.",
          );
        }
      }
      return {
        resolvedByPath,
        choices: newRecipeProductChoices(decisions, previous),
      };
    },
  );

  const pending = resolvedEntries.filter((entry) => entry.choices.length > 0);
  if (pending.length === 0) return;

  const codes = [
    ...new Set(pending.flatMap((p) => p.choices.map(([, id]) => id))),
  ];
  const productIds = await resolveAllPresent(tx, "product", codes);
  const links = productIds.length
    ? await tx
        .select({
          productCode: product.shortcode,
          ingredientCode: ingredient.shortcode,
        })
        .from(product)
        .innerJoin(ingredient, eq(product.ingredientId, ingredient.id))
        .where(
          and(
            inArray(product.id, productIds),
            notDeleted(product),
            notDeleted(ingredient),
          ),
        )
        .for("share", { of: product })
    : [];
  const ingredientByProduct = new Map(
    links.map((link) => [
      parseShortcodeFor("product", link.productCode),
      parseShortcodeFor("ingredient", link.ingredientCode),
    ]),
  );
  for (const { resolvedByPath, choices } of pending) {
    for (const [path, productId] of choices) {
      if (
        !recipeProductChoiceFits(
          resolvedByPath.get(path),
          ingredientByProduct.get(productId),
        )
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Choose a product linked to the ingredient on this recipe line.",
        );
      }
    }
  }
}

/** A protocol adapter may compare its stale projection while this update owns
 * the row lock. The Meal repository remains the only owner of writes. */
type MealMutationHooks = {
  beforeUpdate?: (tx: DrizzleTransaction, id: MealId) => Promise<void>;
};

/** The scalar-column subset of `MealUpdateInput["data"]` — everything except
 * the image write fields, which `syncEntityImages` handles separately. */
type MealColumnPatch = Pick<
  MealUpdateInput["data"],
  "date" | "name" | "sortOrder" | "mealType" | "mealKind"
> & {
  placeId?: PlaceId | null;
  sourceTransactionRecordId?: SourceTransactionRecordId | null;
};

const mealRecipeCostStatus = z.enum(["partial", "unavailable"]);
const partialMealRecipeCost = sqlEnumConstant(
  mealRecipeCostStatus,
  mealRecipeCostStatus.enum.partial,
);
const unavailableMealRecipeCost = sqlEnumConstant(
  mealRecipeCostStatus,
  mealRecipeCostStatus.enum.unavailable,
);
const mealRecipeCost = effectiveMealRecipeCostSql(
  "meal_cost_recipe",
  "recipe_cost",
);

// `mealType` must sort by slot, not by slug: a plain text ordering puts
// dessert before dinner, which reads as a broken table. `mealTypeValues`
// declaration order IS clock order (the calendar sorts a day by it), so
// `array_position` over that tuple is the same ranking `mealTypeRank`
// applies client-side. Unslotted meals sort last in both directions.
export const mealScaffold = listScaffold("meal", meal, {
  readSchema: mealRepositoryReadSchema,
  derived: {
    mealType: sql`array_position(${sql.raw(
      `ARRAY[${mealTypeValues.map((v) => `'${v}'`).join(",")}]::text[]`,
    )}, ${meal.mealType})`,
    recipeCostCoverage: sql`EXISTS (
      SELECT 1 FROM "MealRecipe" meal_cost_recipe
      JOIN "Recipe" recipe_cost
        ON recipe_cost."id" = meal_cost_recipe."recipeId"
      WHERE meal_cost_recipe."mealId" = ${meal.id}
        AND ${notDeleted("meal_cost_recipe")}
        AND ${notDeleted("recipe_cost")}
        AND (
          ${mealRecipeCost} ->> 'status' = ${partialMealRecipeCost}
          OR (
            ${mealRecipeCost} ->> 'status' = ${unavailableMealRecipeCost}
            AND COALESCE((${mealRecipeCost} #>> '{coverage,total}')::int, 0) > 0
          )
        )
    )`,
  },
  read: {
    search: mealSearch,
    // The derived `mealType` is the slot's sort rank; the read keeps the slot.
    columns: { mealType: meal.mealType, displayName: mealTitleSql() },
    // A name sort puts every unnamed meal in one NULL block; order it by day.
    tieBreaker: sql`${meal.date} desc`,
    media: true,
    bindings: (bind) => {
      const planned = bind.ids(async ({ db, ids }) => {
        const rows = await getRelationalDb(db).query.meal.findMany({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(
                table,
                inArray(
                  meal.id,
                  ids.map((id) => parseEntityId("meal", id)),
                ),
              ),
          },
          columns: { id: true, shortcode: true },
          with: { recipes: relations.meal.full.with.recipes },
        });
        return new Map(rows.map((row) => [row.id, mealRecipeFields(row)]));
      });
      const foodEntries = bind.ids(({ db, ids }) =>
        loadMealFoodEntriesByMealIds(
          db,
          ids.map((id) => parseEntityId("meal", id)),
        ),
      );
      const chargeLinks = bind.batch(({ db, rows }) =>
        readMealChargeLinks(db, [
          ...new Set(
            rows.flatMap((row) => row.sourceTransactionRecordId ?? []),
          ),
        ]),
      );
      return [
        chargeLinks.fields(
          rawMealOutput.pick({
            sourceTransactionRecordId: true,
            chargeAmount: true,
            chargeDate: true,
          }),
          (row, links) => {
            const charge = row.sourceTransactionRecordId
              ? links.get(row.sourceTransactionRecordId)
              : undefined;
            return {
              sourceTransactionRecordId: charge
                ? parseShortcodeFor("sourceTransactionRecord", charge.shortcode)
                : null,
              chargeAmount: charge ? mealChargeAmount(charge) : null,
              chargeDate: charge?.statementDate ?? null,
            };
          },
        ),
        planned.fields(
          rawMealList.pick({ recipes: true, recipeNames: true }),
          (row, loaded) => {
            const values = loaded.get(row.id);
            if (!values) throw new Error("Meal recipes were not loaded");
            return values;
          },
        ),
        foodEntries.fields(
          rawMealList.pick({ foodEntries: true }),
          (row, loaded) => {
            const mealId = parseShortcodeFor("meal", row.shortcode);
            return {
              foodEntries: (loaded.get(row.id) ?? []).map((entry) =>
                mapMealFoodEntryRow(mealId, entry),
              ),
            };
          },
        ),
        planned.fields(
          rawMealList.pick({
            totals: true,
            cost: true,
            calories: true,
            costTotalLabel: true,
          }),
          (row, loaded) => {
            const values = loaded.get(row.id);
            if (!values) throw new Error("Meal totals require loaded recipes");
            return mealTotalsFields(values.recipes);
          },
        ),
        galleryReads(bind, rawMealList),
      ];
    },
  },
});

// Read path through the shared reader. The write path stays hand-rolled: meal
// create/update/delete manage mealRecipe children inside a transaction.
const mealReader = createEntityReader({
  entity: "meal",
  scaffold: mealScaffold,
  output: rawMealOutput,
});

/** One live Meal by internal id, or null. */
export const readMealById = mealReader.getByIDOrNull;

/** Throws MEAL_NOT_FOUND if the meal is missing — for callers that need a value. */
export const requireMeal = mealReader.getByID;

/** Meals whose date falls within [from, to] (inclusive) — the calendar query. */
// Bounds are "YYYY-MM-DD" strings compared against the date column (ISO date
// strings sort chronologically), so the calendar query has no timezone shift.
export const getMealsByDateRange = async (
  db: Database,
  from: string,
  to: string,
): Promise<RawMealOutput[]> => {
  const rows = await getDb(db)
    .select({ id: meal.id })
    .from(meal)
    .where(and(gte(meal.date, from), lte(meal.date, to), notDeleted(meal)))
    // Copied meals share one transaction timestamp, so the id settles ties.
    .orderBy(
      asc(meal.date),
      asc(meal.sortOrder),
      asc(meal.createdAt),
      asc(meal.id),
    );
  const read = await mealScaffold.getByIds(
    db,
    rows.map((row) => row.id),
  );
  return read.data.map((row) => rawMealOutput.parse(row));
};

/** Compact, bounded Home projection over the same canonical date ordering. */
export const getUpcomingMealSummary = async (
  db: Database,
  from: string,
  to: string,
  limit = 4,
): Promise<RawUpcomingMealSummary[]> => {
  const rows = await getRelationalDb(db).query.meal.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(gte(meal.date, from), lte(meal.date, to), notDeleted(meal)),
        ),
    },
    orderBy: (m, { asc }) => [
      asc(m.date),
      asc(m.sortOrder),
      asc(m.createdAt),
      asc(m.id),
    ],
    limit,
    columns: {
      shortcode: true,
      date: true,
      mealType: true,
      mealKind: true,
    },
    extras: {
      displayName: (table: PgTable) =>
        relationalSql(table, mealTitleSql().as("displayName")),
    },
    with: {
      recipes: {
        columns: {
          scale: true,
          deletedAt: true,
          decisions: true,
          decisionTotals: true,
          decisionTotalsComputedAt: true,
        },
        with: {
          recipe: {
            columns: {
              totals: true,
              totalsComputedAt: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });
  return rows.map((row) => ({
    id: parseShortcodeFor("meal", row.shortcode),
    date: row.date,
    displayName: z.string().parse(row.displayName),
    mealType: row.mealType,
    mealKind: row.mealKind,
    totals: rollupMealTotals(row.recipes),
  }));
};

export const createMealWithEntityId = defineMutationWriter({
  entity: "meal",
  read: async (
    receipt: MutationReceipt<"meal">,
    db: Database,
    _data: MealCreateInput,
    _actor: ActorContext,
  ) => readMutationById(requireMeal, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: MealCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      // Place merges take the money lock before the hierarchy and Place rows.
      if (
        data.sourceTransactionRecordId ||
        data.placeId ||
        data.restaurantPlace
      )
        await acquireMoneyLock(tx);
      const placeId = data.placeId
        ? await lockMealPlace(
            tx,
            await resolveOrThrow(tx, "place", data.placeId),
          )
        : data.restaurantPlace
          ? (
              await resolveOrCreateRestaurantPlace(
                tx,
                data.restaurantPlace,
                actor,
              )
            ).id
          : null;
      let sourceTransactionRecordId = null;
      if (data.sourceTransactionRecordId) {
        sourceTransactionRecordId = await requireMealCharge(
          tx,
          await resolveMealChargeId(tx, data.sourceTransactionRecordId),
          data.date,
        );
      }
      const mealValues = {
        placeId,
        sourceTransactionRecordId,
        date: data.date,
        name: data.name ?? null,
        sortOrder: data.sortOrder ?? null,
        mealType: data.mealType ?? null,
        // The column default supplies "cooked" when the value is omitted.
        ...(data.mealKind === undefined ? {} : { mealKind: data.mealKind }),
      };
      const fields = holdFieldsValues("meal", mealValues, "create");
      const created = await insertWithShortcode(tx, "meal", fields.values);
      await fields.settle(tx, actor, created);
      if (data.recipes?.length) {
        // `resolveAllOrThrow` returns ids positionally, one per input code, so
        // `recipeIds[i]` pairs with `data.recipes[i]` — the documented zip case.
        const recipeIds = await resolveAllOrThrow(
          tx,
          "recipe",
          data.recipes.map((recipe) => recipe.recipeId),
        );
        await validateRecipeProductChoices(
          tx,
          data.recipes.map((entry, i) => ({
            recipeId: recipeIds[i]!,
            decisions: entry.decisions,
          })),
        );
        await tx
          .insert(mealRecipe)
          .values(
            data.recipes.map((entry, i) =>
              mealRecipeValues(created.id, recipeIds[i]!, entry),
            ),
          );
        if (
          data.recipes.some((r) => hasNutritionAffectingDecisions(r.decisions))
        )
          await requestDerivedCatchUp(tx);
      }
      if (data.pendingImageIds && data.pendingImageIds.length > 0) {
        const resolvedImageIds = await resolveAllOrThrow(
          tx,
          "image",
          data.pendingImageIds,
        );
        await associateUploadedImages(
          tx,
          galleryBinding("meal"),
          created.id,
          resolvedImageIds,
        );
      }
      await logAuditEntry(tx, actor, {
        entityKind: "meal",
        entityId: created.id,
        action: "create",
      });
      return created.id;
    });
    return readOutput({ entityId: id });
  },
});

export const updateMeal = defineMutationWriter({
  entity: "meal",
  read: async (
    receipt: MutationReceipt<"meal">,
    db: Database,
    _id: MealId,
    _data: MealUpdateInput["data"],
    _actor: ActorContext,
    _hooks?: MealMutationHooks,
  ) => ({
    meal: await requireMeal(db, receipt.entityId),
    detachedImageKeys: receipt.detachedImageKeys ?? [],
  }),
  write: async (
    readOutput,
    db: Database,
    id: MealId,
    data: MealUpdateInput["data"],
    actor: ActorContext,
    hooks?: MealMutationHooks,
  ) => {
    let detachedImageKeys: string[] = [];
    // Mutation + audit in one transaction so the change is never left unrecorded.
    await withTransaction(db, async (tx) => {
      const mealPatch: MealColumnPatch = {};
      if (data.sourceTransactionRecordId !== undefined || data.placeId)
        await acquireMoneyLock(tx);
      if (data.placeId !== undefined) {
        mealPatch.placeId = data.placeId
          ? await lockMealPlace(
              tx,
              await resolveOrThrow(tx, "place", data.placeId),
            )
          : null;
      }
      await hooks?.beforeUpdate?.(tx, id);
      if (data.date !== undefined) mealPatch.date = data.date;
      if (data.name !== undefined) mealPatch.name = data.name;
      if (data.sortOrder !== undefined) mealPatch.sortOrder = data.sortOrder;
      if (data.mealType !== undefined) mealPatch.mealType = data.mealType;
      if (data.mealKind !== undefined) mealPatch.mealKind = data.mealKind;
      const [before] = await tx
        .select({
          date: meal.date,
          mealType: meal.mealType,
          mealKind: meal.mealKind,
          sourceTransactionRecordId: meal.sourceTransactionRecordId,
          placeId: meal.placeId,
        })
        .from(meal)
        .where(and(eq(meal.id, id), notDeleted(meal)))
        .for("update");
      if (!before)
        throw createAppError(
          "MEAL_NOT_FOUND",
          "The meal is no longer available.",
        );
      if (data.sourceTransactionRecordId !== undefined) {
        mealPatch.sourceTransactionRecordId = data.sourceTransactionRecordId
          ? await requireMealCharge(
              tx,
              await resolveMealChargeId(tx, data.sourceTransactionRecordId),
              data.date ?? before.date,
              before.sourceTransactionRecordId,
            )
          : null;
      }
      const fields = holdFieldsValues("meal", mealPatch);
      const updated = await updateLiveAndReturn(tx, meal, fields.values, id);
      await fields.settle(tx, actor, updated, before ?? {});
      ({ detachedImageKeys } = await syncEntityImages(
        tx,
        "meal",
        galleryBinding("meal"),
        id,
        data,
      ));
      await logAuditEntry(tx, actor, {
        entityKind: "meal",
        entityId: id,
        action: "update",
      });
    });
    return readOutput({ entityId: id, detachedImageKeys });
  },
  item: (full) => full.meal,
});

/**
 * A portion has two independent meanings: it is served at its target Meal
 * and sourced from its MealRecipe. Removing the source Meal removes both
 * sides; a portion targeted at a different Meal remains only when its source
 * occurrence remains live.
 */
export const removeSourcedPortions = async (
  tx: DrizzleTransaction,
  ids: MealId[],
) => {
  const sourceOccurrences = await tx
    .select({ id: mealRecipe.id })
    .from(mealRecipe)
    .where(and(inArray(mealRecipe.mealId, ids), notDeleted(mealRecipe)))
    .orderBy(mealRecipe.id)
    .for("update");
  if (sourceOccurrences.length === 0) return;
  await tx
    .update(mealRecipePortion)
    .set({ deletedAt: new Date() })
    .where(
      and(
        inArray(
          mealRecipePortion.mealRecipeId,
          sourceOccurrences.map((row) => row.id),
        ),
        notDeleted(mealRecipePortion),
      ),
    );
};

/** Meal deletes take uuids; the policy cascades entries, plans and portions. */
export const deleteMeals = (db: Database, ids: MealId[], actor: ActorContext) =>
  deleteByPolicy(db, {
    entity: "meal",
    ids,
    actor,
  });

const mealRecipeValues = (
  mealId: MealId,
  recipeId: RecipeId,
  input: MealRecipeInput,
) => ({
  mealId,
  recipeId,
  scale: input.scale,
  sortOrder: input.sortOrder ?? null,
  estimatedYieldGrams: input.estimatedYieldGrams ?? null,
  decisions: input.decisions ?? null,
  ...decisionTotalsColumnsFor(input.decisions),
});

export const addRecipeToMeal = async (
  db: Database,
  mealId: MealId,
  input: MealRecipeInput,
  actor: ActorContext,
): Promise<{ meal: RawMealOutput; mealRecipeId: MealRecipeId }> => {
  const mealRecipeId = await withTransaction(db, async (tx) => {
    const recipeId = await resolveOrThrow(tx, "recipe", input.recipeId);
    await validateRecipeProductChoices(tx, [
      { recipeId, decisions: input.decisions },
    ]);
    // Repeats are INTENTIONAL, not a duplicate bug: a meal may serve the same
    // recipe more than once at different scales, and each occurrence must stay
    // a distinguishable shopping-list contribution. Guard-backed by
    // "returns distinct occurrence handles for repeated recipes and preserves shopping contributions"
    // (repo/meal.integration.test.ts). So no unique index on
    // (mealId, recipeId) and no upsert — retry-safety for a re-sent MCP call
    // would need an explicit idempotency key, which this deliberately is not.
    const occurrence = await insertAndReturn(
      tx,
      mealRecipe,
      mealRecipeValues(mealId, recipeId, input),
    );
    if (hasNutritionAffectingDecisions(input.decisions))
      await requestDerivedCatchUp(tx);
    await logAuditEntry(tx, actor, {
      entityKind: "meal",
      entityId: mealId,
      action: "update",
    });
    return occurrence.id;
  });
  return { meal: await requireMeal(db, mealId), mealRecipeId };
};

/** Resolve the parent meal of a (non-deleted) meal-recipe row. */
const getMealIdForRecipe = async (
  db: Database,
  id: MealRecipeId,
): Promise<MealId> => {
  const [row] = await getDb(db)
    .select({ mealId: mealRecipe.mealId })
    .from(mealRecipe)
    .where(and(eq(mealRecipe.id, id), notDeleted(mealRecipe)))
    .limit(1);
  if (!row) {
    throw createAppError(
      "MEAL_RECIPE_NOT_FOUND",
      `Meal recipe ${id} not found`,
    );
  }
  return row.mealId;
};

export const updateMealRecipe = async (
  db: Database,
  id: MealRecipeId,
  data: {
    scale?: number;
    sortOrder?: number | null;
    decisions?: RecipeDecisions;
    expectedBatch?: { scale: number; decisions: RecipeDecisions };
    cookNote?: string | null;
  },
  actor: ActorContext,
): Promise<RawMealOutput> => {
  const mealId = await getMealIdForRecipe(db, id);
  await withTransaction(db, async (tx) => {
    const recipePatch: Partial<typeof mealRecipe.$inferInsert> = {};
    if (data.scale !== undefined) recipePatch.scale = data.scale;
    if (data.sortOrder !== undefined) recipePatch.sortOrder = data.sortOrder;
    if (data.cookNote !== undefined) {
      recipePatch.cookNote =
        data.cookNote === null || data.cookNote.length === 0
          ? null
          : data.cookNote;
    }
    if (
      data.expectedBatch ||
      data.decisions !== undefined ||
      hasRecipeProductChoices(data.decisions)
    ) {
      const [current] = await tx
        .select({
          recipeId: mealRecipe.recipeId,
          scale: mealRecipe.scale,
          decisions: mealRecipe.decisions,
        })
        .from(mealRecipe)
        .where(and(eq(mealRecipe.id, id), notDeleted(mealRecipe)))
        .for("update");
      if (!current)
        throw createAppError("MEAL_RECIPE_NOT_FOUND", "Meal recipe not found");
      if (
        data.expectedBatch &&
        (current.scale !== data.expectedBatch.scale ||
          !isEqual(current.decisions ?? {}, data.expectedBatch.decisions))
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This batch changed. Reopen it to review the latest choices before saving.",
        );
      }
      if (data.decisions !== undefined) {
        await validateRecipeProductChoices(tx, [
          {
            recipeId: current.recipeId,
            decisions: data.decisions,
            previous: current.decisions,
          },
        ]);
      }
    }
    if (data.decisions !== undefined) {
      // Stored totals are unscaled, so only a decisions change invalidates them.
      recipePatch.decisions = data.decisions;
      Object.assign(recipePatch, decisionTotalsColumnsFor(data.decisions));
    }
    const liveOccurrence = and(eq(mealRecipe.id, id), notDeleted(mealRecipe));
    const [updated] = Object.keys(recipePatch).length
      ? await tx
          .update(mealRecipe)
          .set(recipePatch)
          .where(liveOccurrence)
          .returning({ id: mealRecipe.id })
      : await tx
          .select({ id: mealRecipe.id })
          .from(mealRecipe)
          .where(liveOccurrence)
          .for("update");
    if (!updated)
      throw createAppError("MEAL_RECIPE_NOT_FOUND", "Meal recipe not found");
    if (hasNutritionAffectingDecisions(data.decisions))
      await requestDerivedCatchUp(tx);
    await logAuditEntry(tx, actor, {
      entityKind: "meal",
      entityId: mealId,
      action: "update",
    });
  });
  return requireMeal(db, mealId);
};

export const removeMealRecipe = async (
  db: Database,
  id: MealRecipeId,
  actor: ActorContext,
): Promise<RawMealOutput> => {
  const mealId = await getMealIdForRecipe(db, id);
  await withTransaction(db, async (tx) => {
    const [lockedMeal] = await tx
      .select({ id: meal.id })
      .from(meal)
      .where(and(eq(meal.id, mealId), notDeleted(meal)))
      .for("key share");
    if (!lockedMeal) throw createAppError("MEAL_NOT_FOUND", "Meal not found");
    const [lockedOccurrence] = await tx
      .select({ id: mealRecipe.id })
      .from(mealRecipe)
      .where(
        and(
          eq(mealRecipe.id, id),
          eq(mealRecipe.mealId, mealId),
          notDeleted(mealRecipe),
        ),
      )
      .for("update");
    if (!lockedOccurrence)
      throw createAppError("MEAL_RECIPE_NOT_FOUND", "Meal recipe not found");
    const now = new Date();
    await tx
      .update(mealRecipePortion)
      .set({ deletedAt: now })
      .where(
        and(
          eq(mealRecipePortion.mealRecipeId, id),
          notDeleted(mealRecipePortion),
        ),
      );
    await tx
      .update(mealRecipe)
      .set({ deletedAt: now })
      .where(and(eq(mealRecipe.id, id), notDeleted(mealRecipe)));
    await logAuditEntry(tx, actor, {
      entityKind: "meal",
      entityId: mealId,
      action: "update",
    });
  });
  return requireMeal(db, mealId);
};
