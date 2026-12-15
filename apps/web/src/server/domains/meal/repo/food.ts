import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import {
  type MealId,
  type MealShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  mealFoodMutationOut,
  setMealIntakeIntentOut,
  type MealNutritionInput,
  type SaveMealFoodInput,
  type SetMealIntakeIntentInput,
  type SetMealIntakeIntentOut,
  type removeMealFoodInput,
} from "@cubby/schemas/meal";
import type { RawMealFoodEntryOut } from "@cubby/schemas/meal-raw-read";
import {
  mealSourceAttribution as mealSourceAttributionSchema,
  type MealSourceAttribution,
} from "@cubby/schemas/meal-source";
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  createIntakeClock,
  defaultIntakeIntentForDate,
  resolveMealIntake,
} from "~/lib/meal-intake";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  amountJsonSql,
  optionalAmountToColumns,
} from "~/server/db/helpers/transform";
import {
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  mealSourceReceipt,
  ledgerParty,
  product,
  ingredient,
  recipe,
} from "~/server/db/schema";
import { lockLedgerPartiesForReference } from "~/server/domains/ledger-party/repo/ledger-party-reference";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

export const mealSourceAttribution = sql<MealSourceAttribution | null>`
  CASE WHEN ${mealSourceReceipt.memberId} IS NOT NULL
    THEN jsonb_build_object('kind', ${mealSourceAttributionSchema.shape.kind.value}::text)
  END
`;

export const saveMealFood = (
  db: Database,
  input: SaveMealFoodInput,
  actor: ActorContext,
) => withTransaction(db, (tx) => writeFood(tx, input, actor));

export const saveMealFoods = (
  db: Database,
  entries: SaveMealFoodInput[],
  actor: ActorContext,
) => withTransaction(db, (tx) => saveMealFoodsTx(tx, entries, actor));

export async function saveMealFoodsTx(
  tx: DrizzleTransaction,
  entries: SaveMealFoodInput[],
  actor: ActorContext,
) {
  await lockLedgerPartiesForReference(
    tx,
    [...new Set(entries.map((entry) => entry.ledgerPartyId))].sort(),
  );
  for (const entry of entries) await writeFood(tx, entry, actor);
  return { saved: entries.length };
}

async function writeFood(
  tx: DrizzleTransaction,
  input: SaveMealFoodInput,
  actor: ActorContext,
) {
  const [eater] = await lockLedgerPartiesForReference(tx, [
    input.ledgerPartyId,
  ]);
  if (!eater || eater.kind === "household")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose a member or guest as the eater.",
    );
  const mealId = await resolveOrThrow(tx, "meal", input.mealId);
  const [target] = await tx
    .select({ id: meal.id, date: meal.date })
    .from(meal)
    .where(and(eq(meal.id, mealId), notDeleted(meal)))
    .for("key share");
  if (!target) throw createAppError("MEAL_NOT_FOUND", "Meal not found");
  const productId =
    input.sourceKind === "product"
      ? await resolveOrThrow(tx, "product", input.productId)
      : null;
  if (productId) {
    const [source] = await tx
      .select({ id: product.id })
      .from(product)
      .where(and(eq(product.id, productId), notDeleted(product)))
      .for("key share");
    if (!source) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
  }
  const ingredientId =
    input.sourceKind === "ingredient"
      ? await resolveOrThrow(tx, "ingredient", input.ingredientId)
      : null;
  if (ingredientId) {
    const [source] = await tx
      .select({ id: ingredient.id, recipeId: ingredient.recipeId })
      .from(ingredient)
      .where(and(eq(ingredient.id, ingredientId), notDeleted(ingredient)))
      .for("key share");
    if (!source)
      throw createAppError("INGREDIENT_NOT_FOUND", "Ingredient not found");
    if (source.recipeId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Use a recipe portion for this ingredient.",
      );
  }
  const now = new Date();
  const baseValues = {
    mealId,
    ledgerPartyId: eater.id,
    productId,
    ingredientId,
    sourceKind: input.sourceKind,
    ...optionalAmountToColumns(input.amount ?? null),
    name: input.sourceKind === "manual" ? input.name : null,
    nutrients: input.sourceKind === "manual" ? input.nutrients : null,
    isEstimate: input.isEstimate ?? false,
  };
  const rows = input.id
    ? await tx
        .update(mealFoodEntry)
        .set({
          ...baseValues,
          ...(input.intakeIntent !== undefined
            ? {
                intakeIntent: input.intakeIntent,
                intakeUpdatedAt: now,
              }
            : {}),
        })
        .where(
          and(
            eq(mealFoodEntry.id, input.id),
            eq(mealFoodEntry.mealId, mealId),
            notDeleted(mealFoodEntry),
          ),
        )
        .returning({ id: mealFoodEntry.id })
    : await tx
        .insert(mealFoodEntry)
        .values({
          ...baseValues,
          intakeIntent:
            input.intakeIntent ?? defaultIntakeIntentForDate(target.date, now),
          intakeUpdatedAt: now,
        })
        .returning({ id: mealFoodEntry.id });
  const saved = rows[0];
  if (!saved)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This food entry is no longer available. Refresh the meal.",
    );
  await logAuditEntry(tx, actor, {
    entityKind: "meal",
    entityId: mealId,
    action: "update",
  });
  return mealFoodMutationOut.parse({ mealId: input.mealId, id: saved.id });
}

export const removeMealFood = (
  db: Database,
  input: typeof removeMealFoodInput._output,
  actor: ActorContext,
) =>
  withTransaction(db, async (tx) => {
    const mealId = await resolveOrThrow(tx, "meal", input.mealId);
    const [removed] = await tx
      .update(mealFoodEntry)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(mealFoodEntry.id, input.id),
          eq(mealFoodEntry.mealId, mealId),
          notDeleted(mealFoodEntry),
        ),
      )
      .returning({ id: mealFoodEntry.id });
    if (!removed)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This food entry is no longer available. Refresh the meal.",
      );
    await logAuditEntry(tx, actor, {
      entityKind: "meal",
      entityId: mealId,
      action: "update",
    });
    return mealFoodMutationOut.parse({ mealId: input.mealId, id: removed.id });
  });

export const setMealFoodIntakeIntent = (
  db: Database,
  input: Extract<SetMealIntakeIntentInput, { entryKind: "food" }>,
  actor: ActorContext,
  asOf?: Date,
): Promise<SetMealIntakeIntentOut> =>
  withTransaction(db, async (tx) => {
    const clock = createIntakeClock(asOf);
    const mealId = await resolveOrThrow(tx, "meal", input.mealId);
    const [target] = await tx
      .select({ id: meal.id, date: meal.date, mealType: meal.mealType })
      .from(meal)
      .where(and(eq(meal.id, mealId), notDeleted(meal)))
      .for("key share");
    if (!target) throw createAppError("MEAL_NOT_FOUND", "Meal not found");
    const [updated] = await tx
      .update(mealFoodEntry)
      .set({
        intakeIntent: input.intakeIntent,
        intakeUpdatedAt: clock.asOf,
      })
      .where(
        and(
          eq(mealFoodEntry.id, input.id),
          eq(mealFoodEntry.mealId, mealId),
          notDeleted(mealFoodEntry),
        ),
      )
      .returning({
        id: mealFoodEntry.id,
        ledgerPartyId: mealFoodEntry.ledgerPartyId,
      });
    if (!updated)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This food entry is no longer available. Refresh the meal.",
      );
    const [eater] = await tx
      .select({ shortcode: ledgerParty.shortcode })
      .from(ledgerParty)
      .where(
        and(eq(ledgerParty.id, updated.ledgerPartyId), notDeleted(ledgerParty)),
      )
      .limit(1);
    if (!eater)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This food entry's eater is no longer available.",
      );
    await logAuditEntry(tx, actor, {
      entityKind: "meal",
      entityId: mealId,
      action: "update",
    });
    const resolved = resolveMealIntake({
      mealDate: target.date,
      mealType: target.mealType,
      intakeIntent: input.intakeIntent,
      asOf: clock.asOf,
      today: clock.today,
    });
    return setMealIntakeIntentOut.parse({
      entryKind: "food",
      mealId: input.mealId,
      id: updated.id,
      mealRecipeId: null,
      ledgerPartyId: parseShortcodeFor("ledgerParty", eater.shortcode),
      intakeIntent: input.intakeIntent,
      intakeState: resolved.state,
      intakeSource: resolved.source,
      intakeUpdatedAt: clock.asOf,
      nextTransitionAt: resolved.nextTransitionAt,
    });
  });

export type MealNutritionRowsQuery =
  | MealNutritionInput
  | { from: string; to: string };

/** Load only target portions; preparing a dish never contributes intake by itself. */
export async function getMealNutritionRows(
  db: Database,
  input: MealNutritionRowsQuery,
) {
  const mealId =
    "mealId" in input ? await resolveOrThrow(db, "meal", input.mealId) : null;
  const mealCondition =
    "from" in input
      ? and(gte(meal.date, input.from), lte(meal.date, input.to))
      : "date" in input
        ? eq(meal.date, input.date)
        : eq(meal.id, mealId!);
  const meals = await getDb(db)
    .select({
      id: meal.id,
      shortcode: meal.shortcode,
      date: meal.date,
      name: meal.name,
      mealType: meal.mealType,
    })
    .from(meal)
    .where(and(notDeleted(meal), mealCondition))
    .orderBy(meal.date, meal.sortOrder, meal.createdAt);
  const ids = meals.map((row) => row.id);
  const sourceMeal = alias(meal, "NutritionSourceMeal");
  const [portions, foods] = ids.length
    ? await Promise.all([
        getDb(db)
          .select({
            mealId: mealRecipePortion.mealId,
            eaterId: ledgerParty.shortcode,
            eaterName: ledgerParty.name,
            amount: amountJsonSql(
              mealRecipePortion.amountValue,
              mealRecipePortion.amountUnit,
            ),
            confirmedAt: mealRecipePortion.confirmedAt,
            provenance: mealSourceAttribution,
            intakeIntent: mealRecipePortion.intakeIntent,
            intakeUpdatedAt: mealRecipePortion.intakeUpdatedAt,
            mealRecipeId: mealRecipe.id,
            sourceMealId: sourceMeal.shortcode,
            recipeInternalId: recipe.id,
            recipeId: recipe.shortcode,
            name: recipe.name,
            recipeTotals: recipe.totals,
            totalsComputedAt: recipe.totalsComputedAt,
            recipeYield: recipe.yield,
            recipeServings: recipe.servings,
            scale: mealRecipe.scale,
            decisions: mealRecipe.decisions,
            decisionTotals: mealRecipe.decisionTotals,
            decisionTotalsComputedAt: mealRecipe.decisionTotalsComputedAt,
            actualYieldGrams: mealRecipe.actualYieldGrams,
            estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
          })
          .from(mealRecipePortion)
          .leftJoin(
            mealSourceReceipt,
            and(
              eq(mealSourceReceipt.portionId, mealRecipePortion.id),
              eq(mealSourceReceipt.memberId, mealRecipePortion.ledgerPartyId),
            ),
          )
          .innerJoin(
            mealRecipe,
            and(
              eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
              notDeleted(mealRecipe),
            ),
          )
          .innerJoin(
            sourceMeal,
            and(eq(mealRecipe.mealId, sourceMeal.id), notDeleted(sourceMeal)),
          )
          .innerJoin(
            recipe,
            and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
          )
          .innerJoin(
            ledgerParty,
            and(
              eq(mealRecipePortion.ledgerPartyId, ledgerParty.id),
              notDeleted(ledgerParty),
            ),
          )
          .where(
            and(
              inArray(mealRecipePortion.mealId, ids),
              notDeleted(mealRecipePortion),
            ),
          )
          .orderBy(mealRecipe.sortOrder, mealRecipePortion.createdAt),
        getDb(db)
          .select({
            entry: mealFoodEntry,
            provenance: mealSourceAttribution,
            eaterId: ledgerParty.shortcode,
            eaterName: ledgerParty.name,
            productId: product.shortcode,
            productName: product.name,
            productDeletedAt: product.deletedAt,
            ingredientId: ingredient.shortcode,
            ingredientName: ingredient.name,
            ingredientDeletedAt: ingredient.deletedAt,
          })
          .from(mealFoodEntry)
          .leftJoin(
            mealSourceReceipt,
            and(
              eq(mealSourceReceipt.foodId, mealFoodEntry.id),
              eq(mealSourceReceipt.memberId, mealFoodEntry.ledgerPartyId),
            ),
          )
          .innerJoin(
            ledgerParty,
            and(
              eq(mealFoodEntry.ledgerPartyId, ledgerParty.id),
              notDeleted(ledgerParty),
            ),
          )
          // includes-deleted: a corrupted out-of-band Product deletion must not
          // erase the recorded food amount from the eater's nutrition history.
          .leftJoin(product, eq(mealFoodEntry.productId, product.id))
          // includes-deleted: preserve the entered amount after an out-of-band source deletion.
          .leftJoin(ingredient, eq(mealFoodEntry.ingredientId, ingredient.id))
          .where(
            and(inArray(mealFoodEntry.mealId, ids), notDeleted(mealFoodEntry)),
          )
          .orderBy(mealFoodEntry.createdAt),
      ])
    : [[], []];
  return { meals, portions, foods };
}

export interface LoadedMealFoodEntryRow {
  entry: typeof mealFoodEntry.$inferSelect;
  eaterId: string;
  eaterName: string;
  productId: string | null;
  productName: string | null;
  ingredientId: string | null;
  ingredientName: string | null;
}

/** Project one joined `MealFoodEntry` row into its public read shape. */
export function mapMealFoodEntryRow(
  mealId: MealShortcode,
  row: LoadedMealFoodEntryRow,
): RawMealFoodEntryOut {
  const { entry } = row;
  const ledgerPartyId = parseShortcodeFor("ledgerParty", row.eaterId);
  const productId =
    entry.sourceKind === "product" && row.productId
      ? parseShortcodeFor("product", row.productId)
      : null;
  const ingredientId =
    entry.sourceKind === "ingredient" && row.ingredientId
      ? parseShortcodeFor("ingredient", row.ingredientId)
      : null;
  const name =
    entry.sourceKind === "product"
      ? (row.productName ?? entry.name ?? "")
      : entry.sourceKind === "ingredient"
        ? (row.ingredientName ?? entry.name ?? "")
        : (entry.name ?? "");
  return {
    id: entry.id,
    mealId,
    sourceKind: entry.sourceKind,
    ledgerPartyId,
    eater: {
      id: ledgerPartyId,
      name: row.eaterName,
    },
    productId,
    ingredientId,
    name,
    amount: optionalAmountFromColumns(entry),
    nutrients: entry.sourceKind === "manual" ? (entry.nutrients ?? null) : null,
    isEstimate: entry.isEstimate,
    intakeIntent: entry.intakeIntent ?? null,
    intakeUpdatedAt: entry.intakeUpdatedAt ?? null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

/** Batch-load live `MealFoodEntry` rows grouped by internal `mealId`. */
export async function loadMealFoodEntriesByMealIds(
  db: Database | DrizzleTransaction,
  mealIds: readonly MealId[],
): Promise<Map<MealId, LoadedMealFoodEntryRow[]>> {
  const grouped = new Map<MealId, LoadedMealFoodEntryRow[]>();
  if (mealIds.length === 0) return grouped;
  const rows = await unwrapDb(db)
    .select({
      entry: mealFoodEntry,
      eaterId: ledgerParty.shortcode,
      eaterName: ledgerParty.name,
      productId: product.shortcode,
      productName: product.name,
      ingredientId: ingredient.shortcode,
      ingredientName: ingredient.name,
    })
    .from(mealFoodEntry)
    .innerJoin(
      ledgerParty,
      and(
        eq(mealFoodEntry.ledgerPartyId, ledgerParty.id),
        notDeleted(ledgerParty),
      ),
    )
    // includes-deleted: preserve the recorded food entry after an out-of-band Product deletion.
    .leftJoin(product, eq(mealFoodEntry.productId, product.id))
    // includes-deleted: preserve the recorded food entry after an out-of-band Ingredient deletion.
    .leftJoin(ingredient, eq(mealFoodEntry.ingredientId, ingredient.id))
    .where(
      and(inArray(mealFoodEntry.mealId, mealIds), notDeleted(mealFoodEntry)),
    )
    .orderBy(asc(mealFoodEntry.createdAt));

  for (const row of rows) {
    const existing = grouped.get(row.entry.mealId);
    if (existing) existing.push(row);
    else grouped.set(row.entry.mealId, [row]);
  }
  return grouped;
}
