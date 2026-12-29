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
import type {
  MealFoodNutrients,
  StoredMealEntryEvidence,
} from "@cubby/schemas/meal-fields";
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
  or,
} from "drizzle-orm";

import { type IntakeClock, resolveMealIntake } from "~/lib/meal-intake";
import type { ServingObservation } from "~/lib/usual-serving";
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
  eaterId: LedgerPartyShortcode;
  mealId: MealShortcode;
  date: string;
  mealType: MealType | null;
  sourceKind: "product" | "ingredient" | "manual";
  productId: ProductShortcode | null;
  ingredientId: IngredientShortcode | null;
  name: string;
  fdcId?: number;
  portionDescription?: string;
  nutrients: MealFoodNutrients | null;
  amount: MealFoodAmount | null;
  isEstimate: boolean;
  evidence: StoredMealEntryEvidence | null;
  /** The eater said they ate it, rather than time passing. */
  confirmed: boolean;
  intakeState: MealIntakeState;
  createdAt: Date;
}

/** Live direct food entries on meals dated `[from, to]`, newest first. */
export async function readDiaryFoodRows(
  db: Database,
  params: {
    /** Omit for everyone in the household. */
    ledgerPartyId?: LedgerPartyId;
    mealType?: MealType;
    from: string;
    to: string;
    clock: IntakeClock;
  },
): Promise<DiaryFoodRow[]> {
  const rows = await getDb(db)
    .select({
      entry: mealFoodEntry,
      eaterShortcode: ledgerParty.shortcode,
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
        params.mealType ? eq(meal.mealType, params.mealType) : undefined,
      ),
    )
    .innerJoin(ledgerParty, eq(mealFoodEntry.ledgerPartyId, ledgerParty.id))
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
        params.ledgerPartyId
          ? eq(mealFoodEntry.ledgerPartyId, params.ledgerPartyId)
          : undefined,
        notDeleted(mealFoodEntry),
      ),
    )
    .orderBy(desc(meal.date), desc(mealFoodEntry.createdAt))
    .limit(MAX_DIARY_ROWS);
  return rows.flatMap((row): DiaryFoodRow[] => {
    const { entry } = row;
    const { usda: _usda, ...nutrients } = entry.nutrients ?? {};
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
        eaterId: parseShortcodeFor("ledgerParty", row.eaterShortcode),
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
        ...(entry.nutrients?.usda
          ? {
              fdcId: entry.nutrients.usda.food.fdcId,
              portionDescription: entry.nutrients.usda.portionDescription,
            }
          : {}),
        name:
          entry.sourceKind === "product"
            ? (row.productName ?? "")
            : entry.sourceKind === "ingredient"
              ? (row.ingredientName ?? "")
              : (entry.name ?? ""),
        nutrients:
          entry.sourceKind === "manual" &&
          entry.nutrients &&
          Object.keys(nutrients).length
            ? nutrients
            : null,
        amount: optionalAmountFromColumns(entry),
        isEstimate: entry.isEstimate,
        evidence: entry.evidence,
        confirmed: entry.intakeIntent === "logged",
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
    /** Omit for every entry on record. */
    from?: string;
    to: string;
    clock: IntakeClock;
  },
): Promise<{ name: string; rows: DiaryHistoryRow[] }> {
  const { subject, clock } = params;
  const mealWindow = and(
    notDeleted(meal),
    params.from ? gte(meal.date, params.from) : undefined,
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
      .orderBy(
        desc(meal.date),
        desc(mealRecipePortion.createdAt),
        desc(mealRecipePortion.id),
      );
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
    .orderBy(
      desc(meal.date),
      desc(mealFoodEntry.createdAt),
      desc(mealFoodEntry.id),
    );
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

/** Stable identity of a history subject across rows and requests. */
export const historySubjectKey = (subject: DiaryHistorySubject): string =>
  subject.kind === "product"
    ? `product:${subject.productId}`
    : subject.kind === "ingredient"
      ? `ingredient:${subject.ingredientId}`
      : `recipe:${subject.recipeId}`;

/** One entry of one requested subject by one requested person. */
export interface UsualServingRow extends ServingObservation {
  subjectKey: string;
  ledgerPartyId: LedgerPartyShortcode;
}

/**
 * Entries for several subjects and people in one pass. The window, subject,
 * and person counts bound it; deleted or unknown codes simply match nothing.
 */
export async function readUsualServingRows(
  db: Database,
  params: {
    subjects: readonly DiaryHistorySubject[];
    ledgerPartyIds: readonly LedgerPartyShortcode[];
    from: string;
    to: string;
    clock: IntakeClock;
  },
): Promise<UsualServingRow[]> {
  const productIds = params.subjects.flatMap((subject) =>
    subject.kind === "product" ? [subject.productId] : [],
  );
  const ingredientIds = params.subjects.flatMap((subject) =>
    subject.kind === "ingredient" ? [subject.ingredientId] : [],
  );
  const recipeIds = params.subjects.flatMap((subject) =>
    subject.kind === "recipe" ? [subject.recipeId] : [],
  );
  const mealWindow = and(
    notDeleted(meal),
    gte(meal.date, params.from),
    lte(meal.date, params.to),
  );
  const people = and(
    inArray(ledgerParty.shortcode, [...params.ledgerPartyIds]),
    notDeleted(ledgerParty),
  );
  const [foods, portions] = await Promise.all([
    productIds.length || ingredientIds.length
      ? getDb(db)
          .select({
            entry: mealFoodEntry,
            productShortcode: product.shortcode,
            ingredientShortcode: ingredient.shortcode,
            ledgerPartyId: ledgerParty.shortcode,
            date: meal.date,
            mealType: meal.mealType,
          })
          .from(mealFoodEntry)
          .innerJoin(meal, and(eq(meal.id, mealFoodEntry.mealId), mealWindow))
          .innerJoin(
            ledgerParty,
            and(eq(ledgerParty.id, mealFoodEntry.ledgerPartyId), people),
          )
          .leftJoin(
            product,
            and(eq(product.id, mealFoodEntry.productId), notDeleted(product)),
          )
          .leftJoin(
            ingredient,
            and(
              eq(ingredient.id, mealFoodEntry.ingredientId),
              notDeleted(ingredient),
            ),
          )
          .where(
            and(
              notDeleted(mealFoodEntry),
              or(
                inArray(product.shortcode, productIds),
                inArray(ingredient.shortcode, ingredientIds),
              ),
            ),
          )
      : [],
    recipeIds.length
      ? getDb(db)
          .select({
            portion: mealRecipePortion,
            recipeShortcode: recipe.shortcode,
            ledgerPartyId: ledgerParty.shortcode,
            date: meal.date,
            mealType: meal.mealType,
          })
          .from(mealRecipePortion)
          .innerJoin(
            mealRecipe,
            and(
              eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
              notDeleted(mealRecipe),
            ),
          )
          .innerJoin(
            recipe,
            and(
              eq(recipe.id, mealRecipe.recipeId),
              notDeleted(recipe),
              inArray(recipe.shortcode, recipeIds),
            ),
          )
          .innerJoin(
            meal,
            and(eq(meal.id, mealRecipePortion.mealId), mealWindow),
          )
          .innerJoin(
            ledgerParty,
            and(eq(ledgerParty.id, mealRecipePortion.ledgerPartyId), people),
          )
          .where(notDeleted(mealRecipePortion))
      : [],
  ]);
  const { asOf, today } = params.clock;
  return [
    ...foods.map((row) => ({
      subjectKey: row.productShortcode
        ? `product:${row.productShortcode}`
        : `ingredient:${row.ingredientShortcode}`,
      ledgerPartyId: parseShortcodeFor("ledgerParty", row.ledgerPartyId),
      amount: optionalAmountFromColumns(row.entry),
      date: row.date,
      mealType: row.mealType,
      createdAt: row.entry.createdAt,
      intakeState: resolveMealIntake({
        mealDate: row.date,
        mealType: row.mealType,
        intakeIntent: row.entry.intakeIntent,
        asOf,
        today,
      }).state,
    })),
    ...portions.map((row) => ({
      subjectKey: `recipe:${row.recipeShortcode}`,
      ledgerPartyId: parseShortcodeFor("ledgerParty", row.ledgerPartyId),
      amount: optionalAmountFromColumns(row.portion),
      date: row.date,
      mealType: row.mealType,
      createdAt: row.portion.createdAt,
      intakeState: resolveMealIntake({
        mealDate: row.date,
        mealType: row.mealType,
        intakeIntent: row.portion.intakeIntent,
        confirmedAt: row.portion.confirmedAt,
        asOf,
        today,
      }).state,
    })),
  ];
}
