import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import type { DiaryLogInput } from "@cubby/schemas/diary";
import {
  type IngredientId,
  type LedgerPartyId,
  type MealFoodEntryId,
  type MealId,
  type MealShortcode,
  type ProductId,
  mealFoodEntryId,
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
import {
  type MealEntryEvidenceInput,
  mealFoodNutrientValues,
  mealUsdaFoodSnapshot,
  type StoredMealEntryEvidence,
  type StoredMealFoodNutrients,
} from "@cubby/schemas/meal-fields";
import type { RawMealFoodEntryOut } from "@cubby/schemas/meal-raw-read";
import type { MealIntakeIntent } from "@cubby/schemas/meal-shared";
import {
  dataTypeEnum,
  dataTypeLabel,
  getNutrientValueByKey,
  TIER1_NUTRIENT_KEYS,
  type FoodSummary,
} from "@cubby/schemas/usda-food";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { markMemberReplayDirty } from "~/domains/coaching/server/repo/coaching";
import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { mealTitleSql } from "~/domains/meal/server/repo/meal-title";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import { productEvidence } from "~/lib/label-nutrition";
import {
  createIntakeClock,
  defaultIntakeIntentForDate,
  resolveMealIntake,
} from "~/lib/meal-intake";
import { servingBasisUnit } from "~/lib/unit-mapping-utils";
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
  ledgerParty,
  product,
  ingredient,
  recipe,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { evidenceAfterSourceChange, publicEvidence } from "./evidence";

export const saveMealFood = async (
  db: Database,
  input: SaveMealFoodInput,
  actor: ActorContext,
  usdaClient?: UsdaFoodBatchPort,
) => {
  const sources = await resolveUsdaSources([input], usdaClient);
  return withTransaction(db, async (tx) => {
    const saved = await writeFood(tx, input, actor, sources);
    await recordChange(tx, { kind: "source", categories: ["meal"] });
    return saved;
  });
};

export const saveMealFoods = async (
  db: Database,
  entries: SaveMealFoodInput[],
  actor: ActorContext,
  usdaClient?: UsdaFoodBatchPort,
) => {
  const sources = await resolveUsdaSources(entries, usdaClient);
  return withTransaction(db, async (tx) => {
    await lockLedgerPartiesForReference(
      tx,
      entries.map((entry) => entry.ledgerPartyId),
    );
    for (const entry of entries) await writeFood(tx, entry, actor, sources);
    await recordChange(tx, { kind: "source", categories: ["meal"] });
    return { saved: entries.length };
  });
};

export async function resolveUsdaSources(
  entries: (SaveMealFoodInput | DiaryLogInput["entries"][number])[],
  usdaClient: UsdaFoodBatchPort | undefined,
): Promise<Map<number, FoodSummary>> {
  const ids = [
    ...new Set(
      entries.flatMap((entry) => [
        ...(entry.sourceKind === "usda" ||
        (entry.sourceKind === "manual" && entry.fdcId)
          ? [entry.fdcId!]
          : []),
        ...(entry.evidence?.fdcId ? [entry.evidence.fdcId] : []),
      ]),
    ),
  ];
  if (ids.length === 0) return new Map();
  if (!usdaClient)
    throw new Error("USDA client is required for USDA diary logging");
  const foods = await usdaClient.findFoodsBatch(
    ids.map((fdc_id) => ({ kind: "fdc", fdc_id })),
  );
  return new Map(
    ids.map((id, index) => {
      const food = foods[index];
      if (food?.fdc_id !== id)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The selected USDA food is no longer available.",
        );
      return [id, food];
    }),
  );
}

/** The per-100 source record kept beside values derived from a USDA food. */
const usdaSnapshot = (food: FoodSummary, portionDescription?: string) =>
  mealUsdaFoodSnapshot.parse({
    portionDescription,
    food: {
      fdcId: food.fdc_id,
      dataType: food.foodInfo.data_type,
      dataTypeLabel: dataTypeLabel(food.foodInfo.data_type),
      description: food.foodInfo.description,
    },
    basis: { value: 100, unit: servingBasisUnit(food) },
    nutritionInfo: food.nutritionInfo,
  });

/** Keep older manual edits even if a legacy client retained the source. */
export function refreshedUsdaNutrients(
  stored: StoredMealFoodNutrients,
  food: FoodSummary,
  value: number,
) {
  const saved = stored.usda;
  if (!saved || servingBasisUnit(food) !== saved.basis.unit) return stored;
  const dataType = dataTypeEnum.safeParse(saved.food.dataType);
  if (!dataType.success) return stored;
  const { nutrients } = productEvidence(null, {
    fdc_id: saved.food.fdcId,
    foodInfo: {
      description: saved.food.description,
      data_type: dataType.data,
    },
    nutritionInfo: saved.nutritionInfo,
  });
  for (const key of TIER1_NUTRIENT_KEYS) {
    const previous = stored[key];
    const original = getNutrientValueByKey(nutrients, key);
    if (previous == null && original == null) continue;
    if (
      previous == null ||
      original == null ||
      Math.abs(previous - original * (value / saved.basis.value)) > 1e-8
    )
      return stored;
  }
  try {
    const next = usdaFoodNutrients(
      food,
      { value, unit: saved.basis.unit },
      saved.portionDescription,
    );
    return TIER1_NUTRIENT_KEYS.some((key) => next[key] != null) ? next : stored;
  } catch {
    // SILENT: malformed current data must not make a saved day unreadable.
    return stored;
  }
}

function usdaFoodNutrients(
  food: FoodSummary,
  amount: Extract<SaveMealFoodInput, { sourceKind: "usda" }>["amount"],
  portionDescription?: string,
): StoredMealFoodNutrients {
  const unit = servingBasisUnit(food);
  if (unit !== amount.unit)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This USDA food uses ${unit}. Enter an amount in ${unit}.`,
    );
  const usda = usdaSnapshot(food, portionDescription);
  const { nutrients } = productEvidence(null, food);
  const portion = mealFoodNutrientValues.parse(
    Object.fromEntries(
      TIER1_NUTRIENT_KEYS.flatMap((key) => {
        const value = getNutrientValueByKey(nutrients, key);
        return value != null && value >= 0
          ? [[key, value * (amount.value / usda.basis.value)]]
          : [];
      }),
    ),
  );
  return { ...portion, usda };
}

/** A direct food about to be added to an already resolved meal. */
type NewMealFood = DiaryLogInput["entries"][number] & {
  intakeIntent?: MealIntakeIntent;
};
type FoodSource = SaveMealFoodInput | NewMealFood;

/** Source columns of one direct food; the caller has locked any catalog row. */
function foodSourceValues(
  input: FoodSource,
  ids: { productId: ProductId | null; ingredientId: IngredientId | null },
  usdaSources: ReadonlyMap<number, FoodSummary>,
) {
  const usdaFood =
    (input.sourceKind === "usda" || input.sourceKind === "manual") &&
    input.fdcId
      ? usdaSources.get(input.fdcId)
      : undefined;
  if (
    (input.sourceKind === "usda" ||
      (input.sourceKind === "manual" && input.fdcId)) &&
    !usdaFood
  )
    throw new Error("Missing resolved USDA diary food");
  if (
    input.sourceKind === "manual" &&
    usdaFood &&
    input.amount?.unit !== servingBasisUnit(usdaFood)
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This USDA food uses ${servingBasisUnit(usdaFood)}. Enter an amount in ${servingBasisUnit(usdaFood)}.`,
    );
  return {
    ...ids,
    sourceKind:
      input.sourceKind === "usda" ? ("manual" as const) : input.sourceKind,
    ...optionalAmountToColumns(input.amount ?? null),
    name:
      input.sourceKind === "manual"
        ? input.name
        : (usdaFood?.foodInfo.description ?? null),
    nutrients:
      input.sourceKind === "manual"
        ? {
            ...input.nutrients,
            ...(usdaFood
              ? { usda: usdaSnapshot(usdaFood, input.portionDescription) }
              : {}),
          }
        : input.sourceKind === "usda" && usdaFood
          ? usdaFoodNutrients(usdaFood, input.amount, input.portionDescription)
          : null,
    isEstimate: input.isEstimate ?? false,
  };
}

/** Client evidence with its USDA food replaced by a stored snapshot. */
function storedEvidence(
  { fdcId, ...facts }: MealEntryEvidenceInput,
  usdaSources: ReadonlyMap<number, FoodSummary>,
  existing: StoredMealEntryEvidence | null = null,
): StoredMealEntryEvidence {
  const kept = existing?.usda;
  if (fdcId === undefined || fdcId === kept?.food.fdcId)
    return kept ? { ...facts, usda: kept } : facts;
  const food = usdaSources.get(fdcId);
  if (!food) throw new Error("Missing resolved USDA evidence food");
  return { ...facts, usda: usdaSnapshot(food) };
}

const sourceIdentity = (
  row: Pick<
    typeof mealFoodEntry.$inferSelect,
    "sourceKind" | "productId" | "ingredientId" | "nutrients"
  >,
) =>
  row.productId ??
  row.ingredientId ??
  `${row.sourceKind}:${row.nutrients?.usda?.food.fdcId ?? ""}`;

const assertEater = (party: { kind: string } | undefined) => {
  if (!party || party.kind === "household")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose a member or guest as the eater.",
    );
};

/** Hold live Products until commit, in id order so batches cannot deadlock. */
export async function lockProductsForReference(
  tx: DrizzleTransaction,
  ids: readonly ProductId[],
) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const rows = await tx
    .select({ id: product.id })
    .from(product)
    .where(and(inArray(product.id, wanted), notDeleted(product)))
    .orderBy(product.id)
    .for("key share");
  if (rows.length !== wanted.length)
    throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
}

/** Hold live Ingredients until commit, in id order so batches cannot deadlock. */
export async function lockIngredientsForReference(
  tx: DrizzleTransaction,
  ids: readonly IngredientId[],
) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const rows = await tx
    .select({ id: ingredient.id })
    .from(ingredient)
    .where(and(inArray(ingredient.id, wanted), notDeleted(ingredient)))
    .orderBy(ingredient.id)
    .for("key share");
  if (rows.length !== wanted.length)
    throw createAppError("INGREDIENT_NOT_FOUND", "Ingredient not found");
}

/**
 * Add direct foods to one locked meal with a single insert. Returns the new
 * ids in input order. Locks run people, then Products, then Ingredients, each
 * in id order.
 */
export async function insertMealFoodsTx(
  tx: DrizzleTransaction,
  target: { id: MealId; date: string },
  foods: readonly FoodSource[],
  actor: ActorContext,
  usdaSources: ReadonlyMap<number, FoodSummary>,
): Promise<MealFoodEntryId[]> {
  if (foods.length === 0) return [];
  const eaters = await lockLedgerPartiesForReference(
    tx,
    foods.map((input) => input.ledgerPartyId),
  );
  eaters.forEach(assertEater);
  const productCodes = foods.flatMap((input) =>
    input.sourceKind === "product" ? [input.productId] : [],
  );
  const ingredientCodes = foods.flatMap((input) =>
    input.sourceKind === "ingredient" ? [input.ingredientId] : [],
  );
  const productIds = await resolveAllOrThrow(tx, "product", productCodes);
  const ingredientIds = await resolveAllOrThrow(
    tx,
    "ingredient",
    ingredientCodes,
  );
  await lockProductsForReference(tx, productIds);
  await lockIngredientsForReference(tx, ingredientIds);
  const productByCode = new Map(
    productCodes.map((code, index) => [code, productIds[index]!]),
  );
  const ingredientByCode = new Map(
    ingredientCodes.map((code, index) => [code, ingredientIds[index]!]),
  );
  const now = new Date();
  const defaultIntent = defaultIntakeIntentForDate(target.date, now);
  const rows = foods.map((input, index) => ({
    // Assigned here: RETURNING does not promise insert order.
    id: mealFoodEntryId.parse(crypto.randomUUID()),
    mealId: target.id,
    ledgerPartyId: eaters[index]!.id,
    ...foodSourceValues(
      input,
      {
        productId:
          input.sourceKind === "product"
            ? productByCode.get(input.productId)!
            : null,
        ingredientId:
          input.sourceKind === "ingredient"
            ? ingredientByCode.get(input.ingredientId)!
            : null,
      },
      usdaSources,
    ),
    evidence: input.evidence
      ? storedEvidence(input.evidence, usdaSources)
      : null,
    intakeIntent: input.intakeIntent ?? defaultIntent,
    intakeUpdatedAt: now,
  }));
  await tx.insert(mealFoodEntry).values(rows);
  await logAuditEntry(tx, actor, {
    entityKind: "meal",
    entityId: target.id,
    action: "update",
  });
  return rows.map((row) => row.id);
}

async function writeFood(
  tx: DrizzleTransaction,
  input: SaveMealFoodInput,
  actor: ActorContext,
  usdaSources: Map<number, FoodSummary>,
) {
  const [eater] = await lockLedgerPartiesForReference(tx, [
    input.ledgerPartyId,
  ]);
  assertEater(eater);
  const mealId = await resolveOrThrow(tx, "meal", input.mealId);
  const [target] = await tx
    .select({ id: meal.id, date: meal.date })
    .from(meal)
    .where(and(eq(meal.id, mealId), notDeleted(meal)))
    .for("key share");
  if (!target) throw createAppError("MEAL_NOT_FOUND", "Meal not found");
  if (!input.id) {
    const [id] = await insertMealFoodsTx(
      tx,
      target,
      [input],
      actor,
      usdaSources,
    );
    return mealFoodMutationOut.parse({ mealId: input.mealId, id });
  }
  const productId =
    input.sourceKind === "product"
      ? await resolveOrThrow(tx, "product", input.productId)
      : null;
  if (productId) await lockProductsForReference(tx, [productId]);
  const ingredientId =
    input.sourceKind === "ingredient"
      ? await resolveOrThrow(tx, "ingredient", input.ingredientId)
      : null;
  if (ingredientId) await lockIngredientsForReference(tx, [ingredientId]);
  const [existing] = await tx
    .select()
    .from(mealFoodEntry)
    .where(
      and(
        eq(mealFoodEntry.id, input.id),
        eq(mealFoodEntry.mealId, mealId),
        notDeleted(mealFoodEntry),
      ),
    )
    .for("update");
  if (!existing)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This food entry is no longer available. Refresh the meal.",
    );
  if (
    input.sourceKind === "manual" &&
    input.expectedRevision !== undefined &&
    (existing.updatedAt.toISOString() !== input.expectedRevision ||
      existing.sourceKind !== "manual" ||
      existing.ledgerPartyId !== eater!.id)
  )
    throw createAppError(
      "RECORD_WORK_STALE",
      "This entry changed. Refresh the diary before editing it.",
    );
  const baseValues = {
    ledgerPartyId: eater!.id,
    ...foodSourceValues(input, { productId, ingredientId }, usdaSources),
  };
  baseValues.isEstimate = input.isEstimate ?? existing.isEstimate;
  if (input.sourceKind === "manual" && input.amount === undefined)
    Object.assign(
      baseValues,
      optionalAmountToColumns(optionalAmountFromColumns(existing)),
    );
  // The manual editor submits portion totals, including explicit overrides.
  // Keep the USDA snapshot alongside those values when editing the same food.
  if (
    input.sourceKind === "manual" &&
    existing.nutrients?.usda &&
    baseValues.nutrients &&
    (input.fdcId === undefined ||
      input.fdcId === existing.nutrients.usda.food.fdcId)
  ) {
    const previous = optionalAmountFromColumns(existing);
    const next = optionalAmountFromColumns(baseValues);
    const sameAmount =
      previous?.value === next?.value && previous?.unit === next?.unit;
    if (input.expectedRevision !== undefined || input.fdcId !== undefined) {
      baseValues.nutrients = {
        ...baseValues.nutrients,
        usda: {
          ...existing.nutrients.usda,
          portionDescription: sameAmount
            ? existing.nutrients.usda.portionDescription
            : undefined,
        },
      };
    } else if (
      sameAmount &&
      TIER1_NUTRIENT_KEYS.every(
        (key) =>
          input.nutrients[key] == null ||
          existing.nutrients?.[key] === input.nutrients[key],
      )
    ) {
      // Older editors can rename a portion with a partial nutrient list.
      // A changed value without a source or revision is a manual replacement.
      baseValues.nutrients = { ...existing.nutrients, ...input.nutrients };
    }
  }
  const kept =
    existing.sourceKind !== "manual" &&
    sourceIdentity(existing) === sourceIdentity(baseValues)
      ? existing.evidence
      : evidenceAfterSourceChange(
          existing,
          optionalAmountFromColumns(baseValues),
        );
  const evidence =
    input.evidence === undefined
      ? kept
      : input.evidence && {
          ...(kept === existing.evidence ? {} : kept),
          ...storedEvidence(input.evidence, usdaSources, kept),
        };
  const now = new Date();
  await tx
    .update(mealFoodEntry)
    .set({
      ...baseValues,
      evidence,
      ...(input.intakeIntent !== undefined
        ? { intakeIntent: input.intakeIntent, intakeUpdatedAt: now }
        : {}),
    })
    .where(eq(mealFoodEntry.id, existing.id));
  if (existing.ledgerPartyId !== eater!.id) {
    // Capture only exposes the new member for an updated entry, and an
    // owner-only update may not emit a capture row at all.
    const memberIds = [existing.ledgerPartyId, eater!.id].sort((a, b) =>
      a.localeCompare(b),
    );
    for (const memberId of memberIds)
      await markMemberReplayDirty(tx, memberId, target.date);
  }
  await logAuditEntry(tx, actor, {
    entityKind: "meal",
    entityId: mealId,
    action: "update",
  });
  return mealFoodMutationOut.parse({ mealId: input.mealId, id: existing.id });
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
    await recordChange(tx, { kind: "source", categories: ["meal"] });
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
  | { dates: readonly string[]; memberId?: LedgerPartyId }
  | { from: string; to: string; memberId?: LedgerPartyId };

/** Load only target portions; preparing a dish never contributes intake by itself. */
export async function getMealNutritionRows(
  db: Database,
  input: MealNutritionRowsQuery,
  options?: { membersOnly?: boolean },
) {
  const membersOnly = options?.membersOnly ?? false;
  const memberId = "memberId" in input ? input.memberId : undefined;
  const mealId =
    "mealId" in input ? await resolveOrThrow(db, "meal", input.mealId) : null;
  const mealCondition =
    "from" in input
      ? and(gte(meal.date, input.from), lte(meal.date, input.to))
      : "dates" in input
        ? inArray(meal.date, [...input.dates])
        : "date" in input
          ? eq(meal.date, input.date)
          : eq(meal.id, mealId!);
  const meals = await getDb(db)
    .select({
      id: meal.id,
      shortcode: meal.shortcode,
      date: meal.date,
      name: meal.name,
      displayName: mealTitleSql(),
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
              membersOnly ? eq(ledgerParty.kind, "member") : undefined,
            ),
          )
          .where(
            and(
              inArray(mealRecipePortion.mealId, ids),
              notDeleted(mealRecipePortion),
              memberId == null
                ? undefined
                : eq(mealRecipePortion.ledgerPartyId, memberId),
            ),
          )
          .orderBy(mealRecipe.sortOrder, mealRecipePortion.createdAt),
        getDb(db)
          .select({
            entry: mealFoodEntry,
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
          .innerJoin(
            ledgerParty,
            and(
              eq(mealFoodEntry.ledgerPartyId, ledgerParty.id),
              notDeleted(ledgerParty),
              membersOnly ? eq(ledgerParty.kind, "member") : undefined,
            ),
          )
          // includes-deleted: a corrupted out-of-band Product deletion must not
          // erase the recorded food amount from the eater's nutrition history.
          .leftJoin(product, eq(mealFoodEntry.productId, product.id))
          // includes-deleted: preserve the entered amount after an out-of-band source deletion.
          .leftJoin(ingredient, eq(mealFoodEntry.ingredientId, ingredient.id))
          .where(
            and(
              inArray(mealFoodEntry.mealId, ids),
              notDeleted(mealFoodEntry),
              memberId == null
                ? undefined
                : eq(mealFoodEntry.ledgerPartyId, memberId),
            ),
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
  const { usda, ...nutrients } = entry.nutrients ?? {};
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
    nutrients:
      entry.sourceKind === "manual" && entry.nutrients ? nutrients : null,
    usda: usda?.food,
    isEstimate: entry.isEstimate,
    evidence: publicEvidence(entry.evidence),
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
