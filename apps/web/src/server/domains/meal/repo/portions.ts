import type { ActorContext } from "@cubby/schemas/context";
import {
  type MealRecipeId,
  parseShortcodeFor,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import {
  type GetMealPreparationsInput,
  type MealFoodAmount,
  type GetMealPreparationsOut,
  getMealPreparationsOut,
  type MealPreparationYieldBasis,
  type MealRecipeYieldDetails,
  type SaveMealRecipePreparationInput,
  type SaveMealRecipePreparationOut,
  saveMealRecipePreparationOut,
} from "@cubby/schemas/meal";
import type { MealKind } from "@cubby/schemas/meal-classification";
import { type NutritionTotals } from "@cubby/schemas/nutrition";
import type {
  RecipeDecisions,
  RecipeYield,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { and, eq, inArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { householdLocalDate } from "~/lib/household-date";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import {
  aggregateTotals,
  aggregateEstimates,
  pendingTotals,
  scaleTotals,
} from "~/lib/nutrition-estimates";
import {
  computePhysicalRemainingGrams,
  totalNetGramsForYieldDetails,
} from "~/lib/preparation-yield";
import { safeConvertAmount } from "~/lib/recipe-costing";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { amountJsonSql, amountToColumns } from "~/server/db/helpers/transform";
import {
  ledgerParty,
  meal,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";
import { lockLedgerPartiesForReference } from "~/server/domains/ledger-party/repo/ledger-party-reference";
import type { RecipeCostingService } from "~/server/domains/recipe/repo/recipe-costing";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { effectiveMealRecipeTotals, needsLiveDecisionTotals } from "./helpers";

type PortionRow = {
  id: string;
  targetMealId: string;
  targetMealShortcode: string;
  targetMealDate: string;
  targetMealName: string | null;
  targetMealKind: MealKind;
  ledgerPartyId: string;
  ledgerPartyShortcode: string;
  ledgerPartyName: string;
  ledgerPartyKind: "member" | "guest" | "household";
  amount: MealFoodAmount;
  confirmedAt: Date | null;
};

const gramsForRecipeYield = (
  yieldAmount: RecipeYield | null,
): {
  lower: number;
  upper: number | null;
} | null => {
  if (!yieldAmount) return null;
  const candidates: Array<{
    value: number;
    unit: string;
    upperValue?: number;
  }> = [yieldAmount, ...(yieldAmount.equivalents ?? [])];
  for (const candidate of candidates) {
    const lowerResult = safeConvertAmount(candidate, [], "weight");
    if (lowerResult.isErr()) continue;
    if (candidate.upperValue == null)
      return { lower: lowerResult.value.value, upper: null };
    const upperResult = safeConvertAmount(
      { value: candidate.upperValue, unit: candidate.unit },
      [],
      "weight",
    );
    if (upperResult.isErr()) continue;
    return {
      lower: lowerResult.value.value,
      upper: upperResult.value.value,
    };
  }
  return null;
};

export const yieldBasisFor = (
  actualYieldGrams: number | null,
  estimatedYieldGrams: number | null,
  recipeYield: RecipeYield | null,
  scale: number,
): MealPreparationYieldBasis => {
  if (actualYieldGrams != null)
    return { kind: "actual", lowerGrams: actualYieldGrams, upperGrams: null };
  if (estimatedYieldGrams != null)
    return {
      kind: "estimated",
      lowerGrams: estimatedYieldGrams,
      upperGrams: null,
    };
  const recipeGrams = gramsForRecipeYield(recipeYield);
  if (!recipeGrams)
    return { kind: "missing", lowerGrams: null, upperGrams: null };
  return {
    kind: "recipe",
    lowerGrams: recipeGrams.lower * scale,
    upperGrams: recipeGrams.upper == null ? null : recipeGrams.upper * scale,
  };
};

/** Recalculate a preparation from the current recipe totals on every read. */
export const batchTotalsFor = (
  totals: StoredRecipeTotals | null,
  totalsComputedAt: Date | null,
  scale: number,
): NutritionTotals => {
  if (!totals) return pendingTotals("totals_missing");
  if (!totalsComputedAt) return pendingTotals("totals_stale");
  return scaleTotals(totals, scale);
};

/**
 * A flat occurrence row's scaled batch totals from its effective stored
 * totals: fresh decision totals while its decisions affect totals, else its
 * recipe's.
 */
export const effectiveBatchTotalsFor = (row: {
  decisions: RecipeDecisions | null;
  decisionTotals: StoredRecipeTotals | null;
  decisionTotalsComputedAt: Date | null;
  recipeTotals: StoredRecipeTotals | null;
  totalsComputedAt: Date | null;
  scale: number;
}): NutritionTotals => {
  const effective = effectiveMealRecipeTotals({
    decisions: row.decisions,
    decisionTotals: row.decisionTotals,
    decisionTotalsComputedAt: row.decisionTotalsComputedAt,
    recipe: {
      totals: row.recipeTotals,
      totalsComputedAt: row.totalsComputedAt,
    },
  });
  return batchTotalsFor(effective.totals, effective.computedAt, row.scale);
};

export const portionTotalsFor = (
  batch: NutritionTotals,
  yieldBasis: MealPreparationYieldBasis,
  grams: number,
): NutritionTotals =>
  calculateFoodAmount(
    { value: grams, unit: "g" },
    {
      kind: "recipe",
      batch,
      yieldBasis,
      recipeYield: null,
      servings: null,
      scale: 1,
    },
  ).totals;

/**
 * Resolve the yield basis for a preparation's changes and confirm the
 * definite shares they assign do not exceed the actual cooked yield (or the
 * whole batch, when yield is only estimated or missing). Estimated cooked
 * weight is advisory, not evidence of over-allocation, so weight-only amounts
 * are excluded from the check while yield is unknown.
 */
const resolveYieldBasisAndValidateShares = async (
  tx: DrizzleTransaction,
  occurrence: {
    recipeId: RecipeId;
    scale: number;
    estimatedYieldGrams: number | null;
    actualYieldGrams: number | null;
    yieldDetails: MealRecipeYieldDetails | null;
    sharedGrams: number;
  },
  input: SaveMealRecipePreparationInput,
  finalAmounts: Map<string, MealFoodAmount | null>,
): Promise<{
  basis: MealPreparationYieldBasis;
  nextActualYield: number | null;
  nextYieldDetails: MealRecipeYieldDetails | null;
  nextSharedGrams: number;
}> => {
  let nextActualYield = occurrence.actualYieldGrams;
  let nextYieldDetails = occurrence.yieldDetails;
  if (input.yieldDetails !== undefined) {
    if (input.yieldDetails === null) {
      nextYieldDetails = null;
      if (input.actualYieldGrams !== undefined) {
        nextActualYield = input.actualYieldGrams;
      }
    } else {
      const computedYield = totalNetGramsForYieldDetails(input.yieldDetails);
      if (computedYield == null) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Scale reading must be greater than empty container weight.",
        );
      }
      nextYieldDetails = input.yieldDetails;
      nextActualYield = computedYield;
    }
  } else if (input.actualYieldGrams !== undefined) {
    nextActualYield = input.actualYieldGrams;
    if (input.actualYieldGrams !== occurrence.actualYieldGrams) {
      nextYieldDetails = null;
    }
  }
  const nextSharedGrams =
    input.sharedGrams === undefined
      ? occurrence.sharedGrams
      : input.sharedGrams;
  const [sourceRecipe] = await tx
    .select({
      servings: recipe.servings,
      yield: recipe.yield,
      totals: recipe.totals,
      totalsComputedAt: recipe.totalsComputedAt,
    })
    .from(recipe)
    .where(and(eq(recipe.id, occurrence.recipeId), notDeleted(recipe)));
  if (!sourceRecipe)
    throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
  const basis = yieldBasisFor(
    nextActualYield,
    input.estimatedYieldGrams === undefined
      ? occurrence.estimatedYieldGrams
      : input.estimatedYieldGrams,
    sourceRecipe.yield,
    occurrence.scale,
  );
  const definiteShares = [...finalAmounts.values()].map((amount) => {
    // Estimated cooked weight is advisory, not evidence of over-allocation.
    if (
      !amount ||
      (nextActualYield == null &&
        safeConvertAmount(amount, [], "weight").isOk())
    )
      return 0;
    const share = calculateFoodAmount(amount, {
      kind: "recipe",
      batch: batchTotalsFor(
        sourceRecipe.totals,
        sourceRecipe.totalsComputedAt,
        occurrence.scale,
      ),
      yieldBasis: basis,
      recipeYield: sourceRecipe.yield,
      servings: sourceRecipe.servings,
      scale: occurrence.scale,
    }).batchShare;
    return share.status === "complete" || share.status === "partial"
      ? share.lower
      : 0;
  });
  const sharedShare =
    nextActualYield != null && nextSharedGrams > 0
      ? nextSharedGrams / nextActualYield
      : 0;
  if (
    definiteShares.reduce((sum, share) => sum + share, 0) + sharedShare >
    1 + 1e-9
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Assigned and shared portions exceed the actual cooked yield or the whole batch.",
    );
  return { basis, nextActualYield, nextYieldDetails, nextSharedGrams };
};

const updatePreparationMetadata = async (
  tx: DrizzleTransaction,
  mealRecipeId: MealRecipeId,
  patch: Partial<typeof mealRecipe.$inferInsert>,
) => {
  if (Object.keys(patch).length === 0) return;
  await tx.update(mealRecipe).set(patch).where(eq(mealRecipe.id, mealRecipeId));
};

/**
 * Save the preparation facts for one MealRecipe occurrence. Portions are keyed
 * by target meal and eater; all writes and every affected meal audit happen in
 * one transaction so a reassignment cannot leave either meal with a half view.
 */
export const saveMealRecipePreparation = async (
  db: Database,
  input: SaveMealRecipePreparationInput,
  actor: ActorContext,
): Promise<SaveMealRecipePreparationOut> =>
  withTransaction(db, async (tx) => {
    const [candidateOccurrence] = await tx
      .select({
        id: mealRecipe.id,
        mealId: mealRecipe.mealId,
        recipeId: mealRecipe.recipeId,
        scale: mealRecipe.scale,
        estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
        actualYieldGrams: mealRecipe.actualYieldGrams,
      })
      .from(mealRecipe)
      .where(
        and(eq(mealRecipe.id, input.mealRecipeId), notDeleted(mealRecipe)),
      );
    if (!candidateOccurrence)
      throw createAppError("MEAL_RECIPE_NOT_FOUND", "Meal recipe not found");

    // Reference locks come first across preparation writes and Ledger Party
    // lifecycle mutations. Meal rows come next, then the owned occurrence.
    // Keeping that order prevents a save from racing a target/source Meal
    // deletion or deadlocking a party merge that folds portions.
    const parties = await lockLedgerPartiesForReference(
      tx,
      input.changes.map((change) => change.ledgerPartyId),
    );
    if (parties.some((party) => party.kind === "household"))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The household ledger party cannot be a meal eater.",
      );
    const targetIds = await resolveAllOrThrow(
      tx,
      "meal",
      input.changes.map((change) => change.mealId),
    );
    const mealIds = [
      ...new Set([candidateOccurrence.mealId, ...targetIds]),
    ].sort();
    const lockedMeals = await tx
      .select({ id: meal.id })
      .from(meal)
      .where(and(inArray(meal.id, mealIds), notDeleted(meal)))
      .orderBy(meal.id)
      .for("key share");
    if (lockedMeals.length !== mealIds.length)
      throw createAppError(
        "MEAL_NOT_FOUND",
        "A source or target meal is no longer live.",
      );

    const [occurrence] = await tx
      .select({
        id: mealRecipe.id,
        mealId: mealRecipe.mealId,
        recipeId: mealRecipe.recipeId,
        scale: mealRecipe.scale,
        estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
        actualYieldGrams: mealRecipe.actualYieldGrams,
        yieldDetails: mealRecipe.yieldDetails,
        cookNote: mealRecipe.cookNote,
        sharedGrams: mealRecipe.sharedGrams,
        closedAt: mealRecipe.closedAt,
      })
      .from(mealRecipe)
      .where(and(eq(mealRecipe.id, input.mealRecipeId), notDeleted(mealRecipe)))
      .for("update");
    if (!occurrence || occurrence.mealId !== candidateOccurrence.mealId)
      throw createAppError("MEAL_RECIPE_NOT_FOUND", "Meal recipe not found");

    const existing = await tx
      .select({
        id: mealRecipePortion.id,
        mealId: mealRecipePortion.mealId,
        ledgerPartyId: mealRecipePortion.ledgerPartyId,
        amount: amountJsonSql(
          mealRecipePortion.amountValue,
          mealRecipePortion.amountUnit,
        ),
        confirmedAt: mealRecipePortion.confirmedAt,
      })
      .from(mealRecipePortion)
      .where(
        and(
          eq(mealRecipePortion.mealRecipeId, occurrence.id),
          notDeleted(mealRecipePortion),
        ),
      )
      .orderBy(mealRecipePortion.id)
      .for("update");
    const existingByTargetEater = new Map(
      existing.map((portion) => [
        `${portion.mealId}:${portion.ledgerPartyId}`,
        portion,
      ]),
    );
    const finalAmounts = new Map(
      existing.map((portion) => [
        `${portion.mealId}:${portion.ledgerPartyId}`,
        portion.amount,
      ]),
    );
    for (const [index, change] of input.changes.entries()) {
      const targetId = targetIds[index]!;
      const party = parties[index]!;
      const key = `${targetId}:${party.id}`;
      if (change.action === "remove") finalAmounts.delete(key);
      else finalAmounts.set(key, change.amount);
    }
    const { nextActualYield, nextYieldDetails, nextSharedGrams } =
      await resolveYieldBasisAndValidateShares(
        tx,
        occurrence,
        input,
        finalAmounts,
      );

    const now = new Date();
    for (const [index, change] of input.changes.entries()) {
      const targetId = targetIds[index]!;
      const party = parties[index]!;
      const key = `${targetId}:${party.id}`;
      const prior = existingByTargetEater.get(key);
      if (change.action === "remove") {
        if (prior)
          await tx
            .update(mealRecipePortion)
            .set({ deletedAt: now })
            .where(eq(mealRecipePortion.id, prior.id));
        continue;
      }
      // Confirmation is the consumed-at fact, not the last time this form was
      // saved. A later amount correction must not rewrite when it was consumed.
      const confirmedAt = change.confirmed ? (prior?.confirmedAt ?? now) : null;
      if (prior)
        await tx
          .update(mealRecipePortion)
          .set({
            ...amountToColumns(change.amount),
            confirmedAt,
            deletedAt: null,
          })
          .where(eq(mealRecipePortion.id, prior.id));
      else
        await tx.insert(mealRecipePortion).values({
          mealRecipeId: occurrence.id,
          mealId: targetId,
          ledgerPartyId: party.id,
          ...amountToColumns(change.amount),
          confirmedAt,
        });
    }
    const nextCookNote =
      input.cookNote === undefined
        ? occurrence.cookNote
        : input.cookNote === null || input.cookNote.length === 0
          ? null
          : input.cookNote;
    const nextClosedAt =
      input.closed === undefined
        ? occurrence.closedAt
        : input.closed
          ? (occurrence.closedAt ?? now)
          : null;
    const metadataPatch: Partial<typeof mealRecipe.$inferInsert> = {};
    if (input.estimatedYieldGrams !== undefined) {
      metadataPatch.estimatedYieldGrams = input.estimatedYieldGrams;
    }
    if (
      input.actualYieldGrams !== undefined ||
      input.yieldDetails !== undefined
    ) {
      metadataPatch.actualYieldGrams = nextActualYield;
      metadataPatch.yieldDetails = nextYieldDetails;
    }
    if (input.cookNote !== undefined) {
      metadataPatch.cookNote = nextCookNote;
    }
    if (input.sharedGrams !== undefined) {
      metadataPatch.sharedGrams = nextSharedGrams;
    }
    if (input.closed !== undefined) {
      metadataPatch.closedAt = nextClosedAt;
    }
    await updatePreparationMetadata(tx, occurrence.id, metadataPatch);

    const affectedIds = new Set([
      occurrence.mealId,
      ...existing.map((p) => p.mealId),
      ...targetIds,
    ]);
    for (const mealId of affectedIds)
      await logAuditEntry(tx, actor, {
        entityKind: "meal",
        entityId: mealId,
        action: "update",
      });
    const affectedRows = await tx
      .select({ id: meal.id, shortcode: meal.shortcode })
      .from(meal)
      .where(inArray(meal.id, [...affectedIds]));
    const shortcodeById = new Map(
      affectedRows.map((row) => [row.id, row.shortcode]),
    );
    const affectedMealIds = [...affectedIds].map((id) => {
      const shortcode = shortcodeById.get(id);
      if (!shortcode)
        throw new Error("Affected meal disappeared while saving preparation");
      return parseShortcodeFor("meal", shortcode);
    });
    return saveMealRecipePreparationOut.parse({
      mealRecipeId: occurrence.id,
      estimatedYieldGrams:
        input.estimatedYieldGrams === undefined
          ? occurrence.estimatedYieldGrams
          : input.estimatedYieldGrams,
      actualYieldGrams: nextActualYield,
      yieldDetails: nextYieldDetails,
      cookNote: nextCookNote,
      sharedGrams: nextSharedGrams,
      closedAt: nextClosedAt,
      affectedMealIds,
    });
  });

/**
 * One directional read: a meal is relevant if it prepared an occurrence OR
 * receives one of its portions. Source summaries and target totals then use
 * their own directions so a same-meal portion cannot be counted twice.
 */
const getMealPreparationsRaw = async (
  db: Database,
  input: GetMealPreparationsInput,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
): Promise<GetMealPreparationsOut> => {
  const requestedMealId = await resolveOrThrow(db, "meal", input.mealId);
  const targetMeal = alias(meal, "MealRecipePortionTargetMeal");
  const rows = await getDb(db)
    .select({
      mealRecipeId: mealRecipe.id,
      sourceMealId: meal.id,
      sourceMealShortcode: meal.shortcode,
      sourceMealDate: meal.date,
      sourceMealName: meal.name,
      recipeInternalId: recipe.id,
      recipeShortcode: recipe.shortcode,
      recipeName: recipe.name,
      recipeYield: recipe.yield,
      recipeServings: recipe.servings,
      recipeTotals: recipe.totals,
      totalsComputedAt: recipe.totalsComputedAt,
      scale: mealRecipe.scale,
      estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
      actualYieldGrams: mealRecipe.actualYieldGrams,
      yieldDetails: mealRecipe.yieldDetails,
      cookNote: mealRecipe.cookNote,
      sharedGrams: mealRecipe.sharedGrams,
      closedAt: mealRecipe.closedAt,
      decisions: mealRecipe.decisions,
      decisionTotals: mealRecipe.decisionTotals,
      decisionTotalsComputedAt: mealRecipe.decisionTotalsComputedAt,
      portionId: mealRecipePortion.id,
      targetMealId: targetMeal.id,
      targetMealShortcode: targetMeal.shortcode,
      targetMealDate: targetMeal.date,
      targetMealName: targetMeal.name,
      targetMealKind: targetMeal.mealKind,
      ledgerPartyId: ledgerParty.id,
      ledgerPartyShortcode: ledgerParty.shortcode,
      ledgerPartyName: ledgerParty.name,
      ledgerPartyKind: ledgerParty.kind,
      amount: amountJsonSql(
        mealRecipePortion.amountValue,
        mealRecipePortion.amountUnit,
      ),
      confirmedAt: mealRecipePortion.confirmedAt,
    })
    .from(mealRecipe)
    .innerJoin(meal, and(eq(mealRecipe.mealId, meal.id), notDeleted(meal)))
    .innerJoin(
      recipe,
      and(eq(mealRecipe.recipeId, recipe.id), notDeleted(recipe)),
    )
    .leftJoin(
      mealRecipePortion,
      and(
        eq(mealRecipePortion.mealRecipeId, mealRecipe.id),
        notDeleted(mealRecipePortion),
      ),
    )
    .leftJoin(
      targetMeal,
      and(eq(mealRecipePortion.mealId, targetMeal.id), notDeleted(targetMeal)),
    )
    .leftJoin(
      ledgerParty,
      and(
        eq(mealRecipePortion.ledgerPartyId, ledgerParty.id),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        notDeleted(mealRecipe),
        or(
          eq(mealRecipe.mealId, requestedMealId),
          eq(mealRecipePortion.mealId, requestedMealId),
        ),
      ),
    );

  const preparations = new Map<
    string,
    {
      mealRecipeId: string;
      sourceMealId: string;
      recipeInternalId: RecipeId;
      sourceMeal: { id: string; date: string; name: string | null };
      recipe: { id: string; name: string };
      scale: number;
      estimatedYieldGrams: number | null;
      actualYieldGrams: number | null;
      yieldDetails: MealRecipeYieldDetails | null;
      cookNote: string | null;
      sharedGrams: number;
      closedAt: Date | null;
      decisions: RecipeDecisions | null;
      liveDecisionTotals: boolean;
      yieldBasis: MealPreparationYieldBasis;
      recipeYield: RecipeYield | null;
      recipeServings: number | null;
      totals: NutritionTotals;
      portions: PortionRow[];
    }
  >();
  for (const row of rows) {
    let preparation = preparations.get(row.mealRecipeId);
    if (!preparation) {
      const yieldBasis = yieldBasisFor(
        row.actualYieldGrams,
        row.estimatedYieldGrams,
        row.recipeYield,
        row.scale,
      );
      preparation = {
        mealRecipeId: row.mealRecipeId,
        sourceMealId: row.sourceMealId,
        recipeInternalId: row.recipeInternalId,
        sourceMeal: {
          id: parseShortcodeFor("meal", row.sourceMealShortcode),
          date: row.sourceMealDate,
          name: row.sourceMealName,
        },
        recipe: {
          id: parseShortcodeFor("recipe", row.recipeShortcode),
          name: row.recipeName,
        },
        scale: row.scale,
        estimatedYieldGrams: row.estimatedYieldGrams,
        actualYieldGrams: row.actualYieldGrams,
        yieldDetails: row.yieldDetails,
        cookNote: row.cookNote,
        sharedGrams: row.sharedGrams,
        closedAt: row.closedAt,
        decisions: row.decisions,
        liveDecisionTotals: needsLiveDecisionTotals(row),
        yieldBasis,
        recipeYield: row.recipeYield,
        recipeServings: row.recipeServings,
        totals: effectiveBatchTotalsFor(row),
        portions: [],
      };
      preparations.set(row.mealRecipeId, preparation);
    }
    if (
      row.portionId != null &&
      row.targetMealId != null &&
      row.targetMealShortcode != null &&
      row.targetMealDate != null &&
      row.targetMealKind != null &&
      row.ledgerPartyId != null &&
      row.ledgerPartyShortcode != null &&
      row.ledgerPartyName != null &&
      row.ledgerPartyKind != null &&
      row.amount != null
    ) {
      preparation.portions.push({
        id: row.portionId,
        targetMealId: row.targetMealId,
        targetMealShortcode: row.targetMealShortcode,
        targetMealDate: row.targetMealDate,
        targetMealName: row.targetMealName,
        targetMealKind: row.targetMealKind,
        ledgerPartyId: row.ledgerPartyId,
        ledgerPartyShortcode: row.ledgerPartyShortcode,
        ledgerPartyName: row.ledgerPartyName,
        ledgerPartyKind: row.ledgerPartyKind,
        amount: row.amount,
        confirmedAt: row.confirmedAt,
      });
    }
  }

  // Stored decision totals serve fresh rows; only rows the drain has not
  // reached yet pay for a live engine call.
  if (recipeCosting) {
    const decisionPreparations = [...preparations.values()].filter(
      (preparation) => preparation.liveDecisionTotals && preparation.decisions,
    );
    if (decisionPreparations.length > 0) {
      const computed = await recipeCosting.computeTotalsWithDecisions(
        decisionPreparations.map((preparation) => ({
          recipeId: preparation.recipeInternalId,
          decisions: preparation.decisions!,
        })),
      );
      decisionPreparations.forEach((preparation, index) => {
        const totals = computed.get(index);
        if (totals) {
          preparation.totals = scaleTotals(totals, preparation.scale);
        }
      });
    }
  }

  const confirmedTotals: NutritionTotals[] = [];
  const projectedTotals: NutritionTotals[] = [];
  let confirmedCount = 0;
  let projectedCount = 0;
  const today = householdLocalDate(new Date());
  const outputPreparations = [...preparations.values()].map((preparation) => {
    const preparedHere = preparation.sourceMealId === requestedMealId;
    const calculated = preparation.portions.map((portion) => ({
      portion,
      result: calculateFoodAmount(portion.amount, {
        kind: "recipe",
        batch: preparation.totals,
        yieldBasis: preparation.yieldBasis,
        recipeYield: preparation.recipeYield,
        servings: preparation.recipeServings,
        scale: preparation.scale,
      }),
    }));
    const sumGrams = (entries: typeof calculated) =>
      entries.some(({ result }) => result.grams == null)
        ? null
        : entries.reduce((sum, { result }) => sum + (result.grams ?? 0), 0);
    const assignedGrams = sumGrams(calculated);
    const consumedGrams = sumGrams(
      calculated.filter(({ portion }) => portion.targetMealDate <= today),
    );
    const confirmedGrams = sumGrams(
      calculated.filter(({ portion }) => portion.confirmedAt != null),
    );
    const assignedShare = aggregateEstimates(
      calculated.map(({ result }) => result.batchShare),
    );
    const physicalRemainingGrams =
      preparation.yieldBasis.upperGrams != null
        ? null
        : computePhysicalRemainingGrams({
            producedGrams: preparation.yieldBasis.lowerGrams,
            consumedGrams,
            sharedGrams: preparation.sharedGrams,
          });
    const portions = calculated.map(({ portion, result }) => {
      const { totals } = result;
      const servedHere = portion.targetMealId === requestedMealId;
      if (servedHere) {
        projectedCount += 1;
        projectedTotals.push(totals);
        if (portion.confirmedAt != null) {
          confirmedCount += 1;
          confirmedTotals.push(totals);
        }
      }
      if (portion.ledgerPartyKind === "household")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The household ledger party cannot be a meal eater.",
        );
      return {
        targetMeal: {
          id: parseShortcodeFor("meal", portion.targetMealShortcode),
          date: portion.targetMealDate,
          name: portion.targetMealName,
        },
        eater: {
          id: parseShortcodeFor("ledgerParty", portion.ledgerPartyShortcode),
          name: portion.ledgerPartyName,
          kind: portion.ledgerPartyKind,
        },
        amount: portion.amount,
        grams: result.grams,
        weight: result.weight,
        batchShare: result.batchShare,
        confirmedAt: portion.confirmedAt,
        servedHere,
        totals,
      };
    });
    return {
      mealRecipeId: preparation.mealRecipeId,
      preparedHere,
      sourceMeal: preparation.sourceMeal,
      recipe: preparation.recipe,
      scale: preparation.scale,
      estimatedYieldGrams: preparation.estimatedYieldGrams,
      actualYieldGrams: preparation.actualYieldGrams,
      yieldDetails: preparation.yieldDetails,
      cookNote: preparation.cookNote,
      sharedGrams: preparation.sharedGrams,
      closedAt: preparation.closedAt,
      ...(preparation.decisions ? { decisions: preparation.decisions } : {}),
      yieldBasis: preparation.yieldBasis,
      recipeYield: preparation.recipeYield,
      recipeServings: preparation.recipeServings,
      totals: preparation.totals,
      sourceSummary: preparedHere
        ? {
            assignedGrams,
            consumedGrams,
            confirmedGrams,
            sharedGrams: preparation.sharedGrams,
            assignedShare,
            unassignedGrams:
              preparation.yieldBasis.lowerGrams == null ||
              assignedGrams == null ||
              preparation.yieldBasis.upperGrams != null
                ? null
                : preparation.yieldBasis.lowerGrams -
                  assignedGrams -
                  preparation.sharedGrams,
            physicalRemainingGrams,
          }
        : null,
      portions,
    };
  });
  return getMealPreparationsOut.parse({
    mealId: input.mealId,
    preparations: outputPreparations,
    totals: {
      confirmed: {
        portionCount: confirmedCount,
        totals: aggregateTotals(confirmedTotals),
      },
      projected: {
        portionCount: projectedCount,
        totals: aggregateTotals(projectedTotals),
      },
    },
  });
};

export const getMealPreparations = (
  db: Database,
  input: GetMealPreparationsInput,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
): Promise<GetMealPreparationsOut> =>
  getMealPreparationsRaw(db, input, recipeCosting);
