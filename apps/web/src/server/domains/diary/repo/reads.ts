import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { DiaryHistorySubject } from "@cubby/schemas/diary";
import {
  type IngredientShortcode,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type MealFoodEntryId,
  type MealRecipeId,
  type MealShortcode,
  type ProductShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { MealType } from "@cubby/schemas/meal-classification";
import type { MealFoodNutrients } from "@cubby/schemas/meal-fields";
import type {
  MealFoodAmount,
  MealIntakeState,
} from "@cubby/schemas/meal-shared";
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lte,
} from "drizzle-orm";

import { type IntakeClock, resolveMealIntake } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  inventoryEntry,
  ledgerParty,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  product,
  recipe,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Hard cap on rows a personalization read scans; the window keeps it far below. */
const MAX_DIARY_ROWS = 4000;

/** One direct food entry addressed to a person, resolved at one clock. */
export interface DiaryFoodRow {
  mealId: MealShortcode;
  date: string;
  mealType: MealType | null;
  sourceKind: "product" | "ingredient" | "manual";
  productId: ProductShortcode | null;
  ingredientId: IngredientShortcode | null;
  name: string;
  nutrients: MealFoodNutrients | null;
  amount: MealFoodAmount | null;
  isEstimate: boolean;
  intakeState: MealIntakeState;
  createdAt: Date;
}

/** A person's live direct food entries on meals dated `[from, to]`, newest first. */
export async function readPersonFoodRows(
  db: Database,
  params: {
    ledgerPartyId: LedgerPartyId;
    from: string;
    to: string;
    clock: IntakeClock;
  },
): Promise<DiaryFoodRow[]> {
  const rows = await getDb(db)
    .select({
      entry: mealFoodEntry,
      mealShortcode: meal.shortcode,
      date: meal.date,
      mealType: meal.mealType,
      productShortcode: product.shortcode,
      productName: product.name,
      ingredientShortcode: ingredient.shortcode,
      ingredientName: ingredient.name,
    })
    .from(mealFoodEntry)
    .innerJoin(
      meal,
      and(
        eq(mealFoodEntry.mealId, meal.id),
        notDeleted(meal),
        gte(meal.date, params.from),
        lte(meal.date, params.to),
      ),
    )
    // Suggestions only offer sources that can still be logged.
    .leftJoin(
      product,
      and(eq(mealFoodEntry.productId, product.id), notDeleted(product)),
    )
    .leftJoin(
      ingredient,
      and(
        eq(mealFoodEntry.ingredientId, ingredient.id),
        notDeleted(ingredient),
      ),
    )
    .where(
      and(
        eq(mealFoodEntry.ledgerPartyId, params.ledgerPartyId),
        notDeleted(mealFoodEntry),
      ),
    )
    .orderBy(desc(meal.date), desc(mealFoodEntry.createdAt))
    .limit(MAX_DIARY_ROWS);
  return rows.flatMap((row): DiaryFoodRow[] => {
    const { entry } = row;
    if (entry.sourceKind === "product" && !row.productShortcode) return [];
    if (entry.sourceKind === "ingredient" && !row.ingredientShortcode)
      return [];
    const resolved = resolveMealIntake({
      mealDate: row.date,
      mealType: row.mealType,
      intakeIntent: entry.intakeIntent,
      asOf: params.clock.asOf,
      today: params.clock.today,
    });
    return [
      {
        mealId: parseShortcodeFor("meal", row.mealShortcode),
        date: row.date,
        mealType: row.mealType,
        sourceKind: entry.sourceKind,
        productId: row.productShortcode
          ? parseShortcodeFor("product", row.productShortcode)
          : null,
        ingredientId: row.ingredientShortcode
          ? parseShortcodeFor("ingredient", row.ingredientShortcode)
          : null,
        name:
          entry.sourceKind === "product"
            ? (row.productName ?? "")
            : entry.sourceKind === "ingredient"
              ? (row.ingredientName ?? "")
              : (entry.name ?? ""),
        nutrients: entry.sourceKind === "manual" ? entry.nutrients : null,
        amount: optionalAmountFromColumns(entry),
        isEstimate: entry.isEstimate,
        intakeState: resolved.state,
        createdAt: entry.createdAt,
      },
    ];
  });
}

/** Live stocked inventory entries per product and per ingredient (via linked products). */
export async function readStockCounts(
  db: Database,
  params: {
    productIds: readonly ProductShortcode[];
    ingredientIds: readonly IngredientShortcode[];
  },
): Promise<{
  byProduct: Map<ProductShortcode, number>;
  byIngredient: Map<IngredientShortcode, number>;
}> {
  const byProduct = new Map<ProductShortcode, number>();
  const byIngredient = new Map<IngredientShortcode, number>();
  const stocked = and(
    notDeleted(inventoryEntry),
    eq(inventoryEntry.placement, "stock"),
  );
  const [productRows, ingredientRows] = await Promise.all([
    params.productIds.length
      ? getDb(db)
          .select({ shortcode: product.shortcode, entries: count() })
          .from(inventoryEntry)
          .innerJoin(
            product,
            and(eq(inventoryEntry.productId, product.id), notDeleted(product)),
          )
          .where(
            and(stocked, inArray(product.shortcode, [...params.productIds])),
          )
          .groupBy(product.shortcode)
      : [],
    params.ingredientIds.length
      ? getDb(db)
          .select({ shortcode: ingredient.shortcode, entries: count() })
          .from(inventoryEntry)
          .innerJoin(
            product,
            and(
              eq(inventoryEntry.productId, product.id),
              notDeleted(product),
              isNotNull(product.ingredientId),
            ),
          )
          .innerJoin(
            ingredient,
            and(
              eq(product.ingredientId, ingredient.id),
              notDeleted(ingredient),
            ),
          )
          .where(
            and(
              stocked,
              inArray(ingredient.shortcode, [...params.ingredientIds]),
            ),
          )
          .groupBy(ingredient.shortcode)
      : [],
  ]);
  for (const row of productRows)
    byProduct.set(parseShortcodeFor("product", row.shortcode), row.entries);
  for (const row of ingredientRows)
    byIngredient.set(
      parseShortcodeFor("ingredient", row.shortcode),
      row.entries,
    );
  return { byProduct, byIngredient };
}

/** One eaten-or-planned occurrence of a food for history. */
export interface DiaryHistoryRow {
  entryKind: "food" | "recipePortion";
  id: MealFoodEntryId | null;
  mealRecipeId: MealRecipeId | null;
  mealId: MealShortcode;
  date: string;
  mealType: MealType | null;
  eaterId: LedgerPartyShortcode;
  eaterName: string;
  amount: MealFoodAmount | null;
  intakeState: MealIntakeState;
  createdAt: Date;
}

/** Subject name plus every live entry for it on meals dated `[from, to]`, newest first. */
export async function readFoodHistoryRows(
  db: Database,
  params: {
    subject: DiaryHistorySubject;
    ledgerPartyId?: LedgerPartyId;
    from: string;
    to: string;
    clock: IntakeClock;
  },
): Promise<{ name: string; rows: DiaryHistoryRow[] }> {
  const { subject, clock } = params;
  const mealWindow = and(
    notDeleted(meal),
    gte(meal.date, params.from),
    lte(meal.date, params.to),
  );

  if (subject.kind === "recipe") {
    const recipeId = await resolveOrThrow(db, "recipe", subject.recipeId);
    const [named] = await getDb(db)
      .select({ name: recipe.name })
      .from(recipe)
      .where(eq(recipe.id, recipeId))
      .limit(1);
    const rows = await getDb(db)
      .select({
        portion: mealRecipePortion,
        mealShortcode: meal.shortcode,
        date: meal.date,
        mealType: meal.mealType,
        eaterId: ledgerParty.shortcode,
        eaterName: ledgerParty.name,
      })
      .from(mealRecipePortion)
      .innerJoin(
        mealRecipe,
        and(
          eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
          notDeleted(mealRecipe),
          eq(mealRecipe.recipeId, recipeId),
        ),
      )
      .innerJoin(meal, and(eq(meal.id, mealRecipePortion.mealId), mealWindow))
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, mealRecipePortion.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          notDeleted(mealRecipePortion),
          params.ledgerPartyId
            ? eq(mealRecipePortion.ledgerPartyId, params.ledgerPartyId)
            : undefined,
        ),
      )
      .orderBy(desc(meal.date), desc(mealRecipePortion.createdAt))
      .limit(MAX_DIARY_ROWS);
    return {
      name: named?.name ?? "",
      rows: rows.map((row) => ({
        entryKind: "recipePortion" as const,
        id: null,
        mealRecipeId: row.portion.mealRecipeId,
        mealId: parseShortcodeFor("meal", row.mealShortcode),
        date: row.date,
        mealType: row.mealType,
        eaterId: parseShortcodeFor("ledgerParty", row.eaterId),
        eaterName: row.eaterName,
        amount: optionalAmountFromColumns(row.portion),
        intakeState: resolveMealIntake({
          mealDate: row.date,
          mealType: row.mealType,
          intakeIntent: row.portion.intakeIntent,
          confirmedAt: row.portion.confirmedAt,
          asOf: clock.asOf,
          today: clock.today,
        }).state,
        createdAt: row.portion.createdAt,
      })),
    };
  }

  const [name, sourceFilter] =
    subject.kind === "product"
      ? await (async () => {
          const id = await resolveOrThrow(db, "product", subject.productId);
          const [named] = await getDb(db)
            .select({ name: product.name })
            .from(product)
            .where(eq(product.id, id))
            .limit(1);
          return [named?.name ?? "", eq(mealFoodEntry.productId, id)] as const;
        })()
      : await (async () => {
          const id = await resolveOrThrow(
            db,
            "ingredient",
            subject.ingredientId,
          );
          const [named] = await getDb(db)
            .select({ name: ingredient.name })
            .from(ingredient)
            .where(eq(ingredient.id, id))
            .limit(1);
          return [
            named?.name ?? "",
            eq(mealFoodEntry.ingredientId, id),
          ] as const;
        })();
  const rows = await getDb(db)
    .select({
      entry: mealFoodEntry,
      mealShortcode: meal.shortcode,
      date: meal.date,
      mealType: meal.mealType,
      eaterId: ledgerParty.shortcode,
      eaterName: ledgerParty.name,
    })
    .from(mealFoodEntry)
    .innerJoin(meal, and(eq(meal.id, mealFoodEntry.mealId), mealWindow))
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, mealFoodEntry.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        sourceFilter,
        notDeleted(mealFoodEntry),
        params.ledgerPartyId
          ? eq(mealFoodEntry.ledgerPartyId, params.ledgerPartyId)
          : undefined,
      ),
    )
    .orderBy(desc(meal.date), desc(mealFoodEntry.createdAt))
    .limit(MAX_DIARY_ROWS);
  return {
    name,
    rows: rows.map((row) => ({
      entryKind: "food" as const,
      id: row.entry.id,
      mealRecipeId: null,
      mealId: parseShortcodeFor("meal", row.mealShortcode),
      date: row.date,
      mealType: row.mealType,
      eaterId: parseShortcodeFor("ledgerParty", row.eaterId),
      eaterName: row.eaterName,
      amount: optionalAmountFromColumns(row.entry),
      intakeState: resolveMealIntake({
        mealDate: row.date,
        mealType: row.mealType,
        intakeIntent: row.entry.intakeIntent,
        asOf: clock.asOf,
        today: clock.today,
      }).state,
      createdAt: row.entry.createdAt,
    })),
  };
}
