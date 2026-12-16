import type { ActorContext } from "@cubby/schemas/context";
import {
  type IngredientId,
  type MealFoodEntryId,
  type MealId,
  type MealRecipeId,
  type MealRecipePortionId,
  type MealShortcode,
  type ProductId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  diaryEntryRefKey,
  type EntryChangeOut,
  type MealEntryChange,
} from "@cubby/schemas/meal-entry-change";
import { and, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  ledgerParty,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  product,
} from "~/server/db/schema";
import {
  lockIngredientsForReference,
  lockProductsForReference,
} from "~/server/domains/meal/repo/food";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
type EntryRef = EntryChangeOut["rows"][number]["entry"];
type RelinkChange = Extract<MealEntryChange, { kind: "relink" }>;

export const unavailable = () =>
  createAppError(
    "RECORD_WORK_STALE",
    "An entry in this change is no longer available. Refresh the day and preview again.",
  );

/** Where each selected row is stored, and the meals its change touches. */
export type SelectedRow = {
  ref: EntryRef;
  key: string;
  date: string;
  mealId: MealId;
  mealCode: MealShortcode;
  eaterId: string;
} & (
  | { foodId: MealFoodEntryId }
  | {
      portionId: MealRecipePortionId;
      mealRecipeId: MealRecipeId;
      sourceMealId: MealId;
      sourceMealCode: MealShortcode;
    }
);

/** Selected handles; a relink names entries by id alone, wherever they are. */
const handlesOf = (change: MealEntryChange) =>
  change.kind === "relink"
    ? change.entries.map(({ id }) => ({
        entryKind: "food" as const,
        id,
        mealId: undefined,
      }))
    : [change.keep, ...change.remove];

export async function loadSelection(
  db: Database,
  change: MealEntryChange,
): Promise<SelectedRow[]> {
  const refs = handlesOf(change);
  const foodIds = refs.flatMap((ref) =>
    ref.entryKind === "food" ? [ref.id] : [],
  );
  const batchIds = refs.flatMap((ref) =>
    ref.entryKind === "recipePortion" ? [ref.mealRecipeId] : [],
  );
  const foods = foodIds.length
    ? await getDb(db)
        .select({
          id: mealFoodEntry.id,
          mealId: meal.id,
          mealCode: meal.shortcode,
          date: meal.date,
          eaterId: ledgerParty.shortcode,
        })
        .from(mealFoodEntry)
        .innerJoin(
          meal,
          and(eq(mealFoodEntry.mealId, meal.id), notDeleted(meal)),
        )
        .innerJoin(
          ledgerParty,
          and(
            eq(mealFoodEntry.ledgerPartyId, ledgerParty.id),
            notDeleted(ledgerParty),
          ),
        )
        .where(
          and(inArray(mealFoodEntry.id, foodIds), notDeleted(mealFoodEntry)),
        )
    : [];
  const portions = batchIds.length
    ? await getDb(db)
        .select({
          id: mealRecipePortion.id,
          mealRecipeId: mealRecipe.id,
          sourceMealId: mealRecipe.mealId,
          mealId: meal.id,
          mealCode: meal.shortcode,
          date: meal.date,
          eaterId: ledgerParty.shortcode,
        })
        .from(mealRecipePortion)
        .innerJoin(
          mealRecipe,
          and(
            eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
            notDeleted(mealRecipe),
          ),
        )
        .innerJoin(
          meal,
          and(eq(mealRecipePortion.mealId, meal.id), notDeleted(meal)),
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
            inArray(mealRecipePortion.mealRecipeId, batchIds),
            notDeleted(mealRecipePortion),
          ),
        )
    : [];
  const sourceMeals = portions.length
    ? await getDb(db)
        .select({ id: meal.id, shortcode: meal.shortcode })
        .from(meal)
        .where(
          and(
            inArray(
              meal.id,
              portions.map((row) => row.sourceMealId),
            ),
            notDeleted(meal),
          ),
        )
    : [];
  const sourceMealCode = new Map(
    sourceMeals.map((row) => [row.id, row.shortcode]),
  );
  const byKey = new Map<string, SelectedRow>();
  for (const { id, mealCode, ...row } of foods) {
    const ref: EntryRef = {
      entryKind: "food",
      mealId: parseShortcodeFor("meal", mealCode),
      id,
    };
    byKey.set(diaryEntryRefKey(ref), {
      ...row,
      ref,
      key: diaryEntryRefKey(ref),
      mealCode: ref.mealId,
      foodId: id,
    });
  }
  for (const { id, mealCode, ...row } of portions) {
    const sourceCode = sourceMealCode.get(row.sourceMealId);
    if (!sourceCode) continue;
    const ref: EntryRef = {
      entryKind: "recipePortion",
      mealRecipeId: row.mealRecipeId,
      mealId: parseShortcodeFor("meal", mealCode),
      ledgerPartyId: parseShortcodeFor("ledgerParty", row.eaterId),
    };
    byKey.set(diaryEntryRefKey(ref), {
      ...row,
      ref,
      key: diaryEntryRefKey(ref),
      mealCode: ref.mealId,
      portionId: id,
      sourceMealCode: parseShortcodeFor("meal", sourceCode),
    });
  }
  const selected = refs.map((ref) => {
    const row = byKey.get(diaryEntryRefKey(ref));
    return ref.mealId === undefined || ref.mealId === row?.mealCode
      ? row
      : undefined;
  });
  if (!selected.every((row) => row !== undefined)) throw unavailable();
  if (
    change.kind === "resolveDuplicates" &&
    selected.some(
      (row) =>
        row.eaterId !== selected[0]!.eaterId || row.date !== selected[0]!.date,
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Duplicates must be the same eater's entries on the same day.",
    );
  return selected;
}

export type RelinkTarget =
  | { kind: "product"; id: ProductId; code: string; name: string }
  | { kind: "ingredient"; id: IngredientId; code: string; name: string };

export async function loadTarget(
  db: Database,
  target: RelinkChange["target"],
): Promise<RelinkTarget> {
  if (target.kind === "product") {
    const id = await resolveOrThrow(db, "product", target.productId);
    const [row] = await getDb(db)
      .select({ name: product.name })
      .from(product)
      .where(and(eq(product.id, id), notDeleted(product)));
    if (!row) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
    return { kind: "product", id, code: target.productId, name: row.name };
  }
  const id = await resolveOrThrow(db, "ingredient", target.ingredientId);
  const [row] = await getDb(db)
    .select({ name: ingredient.name })
    .from(ingredient)
    .where(and(eq(ingredient.id, id), notDeleted(ingredient)));
  if (!row)
    throw createAppError("INGREDIENT_NOT_FOUND", "Ingredient not found");
  return { kind: "ingredient", id, code: target.ingredientId, name: row.name };
}

type WritePlan = {
  selected: SelectedRow[];
  removed: SelectedRow[];
  target: RelinkTarget | null;
  relinks: {
    id: MealFoodEntryId;
    values: Partial<typeof mealFoodEntry.$inferInsert>;
  }[];
};
/**
 * Hold everything the recompute reads that another diary write could move, in
 * the order every diary write locks: meals, catalog target, batches, rows.
 * Meals are shared rather than referenced so their day cannot change. A
 * catalog edit that commits later needs no lock: linked history follows it.
 */
async function lockPlan(tx: DrizzleTransaction, plan: WritePlan) {
  const mealIds = new Set(
    plan.selected.flatMap((row) =>
      "portionId" in row ? [row.mealId, row.sourceMealId] : [row.mealId],
    ),
  );
  await tx
    .select({ id: meal.id })
    .from(meal)
    .where(and(inArray(meal.id, [...mealIds]), notDeleted(meal)))
    .orderBy(meal.id)
    .for("share");
  if (plan.target?.kind === "product")
    await lockProductsForReference(tx, [plan.target.id]);
  if (plan.target?.kind === "ingredient")
    await lockIngredientsForReference(tx, [plan.target.id]);
  const portions = plan.selected.flatMap((row) =>
    "portionId" in row ? [row] : [],
  );
  const foodIds = plan.selected.flatMap((row) =>
    "foodId" in row ? [row.foodId] : [],
  );
  if (portions.length > 0)
    await tx
      .select({ id: mealRecipe.id })
      .from(mealRecipe)
      .where(
        and(
          inArray(
            mealRecipe.id,
            portions.map((row) => row.mealRecipeId),
          ),
          notDeleted(mealRecipe),
        ),
      )
      .orderBy(mealRecipe.id)
      .for("update");
  if (foodIds.length > 0)
    await tx
      .select({ id: mealFoodEntry.id })
      .from(mealFoodEntry)
      .where(and(inArray(mealFoodEntry.id, foodIds), notDeleted(mealFoodEntry)))
      .orderBy(mealFoodEntry.id)
      .for("update");
  if (portions.length > 0)
    await tx
      .select({ id: mealRecipePortion.id })
      .from(mealRecipePortion)
      .where(
        and(
          inArray(
            mealRecipePortion.id,
            portions.map((row) => row.portionId),
          ),
          notDeleted(mealRecipePortion),
        ),
      )
      .orderBy(mealRecipePortion.id)
      .for("update");
}

async function writePlan(tx: DrizzleTransaction, plan: WritePlan) {
  for (const { id, values } of plan.relinks)
    await tx.update(mealFoodEntry).set(values).where(eq(mealFoodEntry.id, id));
  const deletedAt = new Date();
  const foodIds = plan.removed.flatMap((row) =>
    "foodId" in row ? [row.foodId] : [],
  );
  if (foodIds.length > 0)
    await tx
      .update(mealFoodEntry)
      .set({ deletedAt })
      .where(inArray(mealFoodEntry.id, foodIds));
  const portionIds = plan.removed.flatMap((row) =>
    "portionId" in row ? [row.portionId] : [],
  );
  if (portionIds.length > 0)
    await tx
      .update(mealRecipePortion)
      .set({ deletedAt })
      .where(inArray(mealRecipePortion.id, portionIds));
}

export async function commitEntryChange<T extends WritePlan>(
  db: Database,
  actor: ActorContext,
  reviewed: T,
  change: MealEntryChange,
  recompute: (locked: Database) => Promise<T>,
) {
  return withTransaction(db, async (tx) => {
    await lockPlan(tx, reviewed);
    const plan = await recompute(databaseForTransaction(tx));
    await writePlan(tx, plan);
    const written = change.kind === "relink" ? plan.selected : plan.removed;
    const affected = new Map<MealId, MealShortcode>(
      written.flatMap((row): [MealId, MealShortcode][] => [
        [row.mealId, row.mealCode],
        ...("portionId" in row
          ? [[row.sourceMealId, row.sourceMealCode] as [MealId, MealShortcode]]
          : []),
      ]),
    );
    await logAuditEntries(
      tx,
      actor,
      [...affected.keys()].sort().map((entityId) => ({
        entityKind: "meal" as const,
        entityId,
        action: "update" as const,
      })),
    );
    await recordChange(tx, { kind: "source", categories: ["meal"] });
    return { affectedMealIds: [...affected.values()] };
  });
}
