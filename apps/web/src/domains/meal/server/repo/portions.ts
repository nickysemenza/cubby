import type { ActorContext } from "@cubby/schemas/context";
import {
  type MealId,
  type MealRecipeId,
  parseShortcodeFor,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import {
  type GetMealPreparationsInput,
  type MealFoodAmount,
  type MealIntakeIntent,
  type GetMealPreparationsOut,
  getMealPreparationsOut,
  type MealPreparationYieldBasis,
  type MealRecipeYieldDetails,
  type SaveMealRecipePreparationInput,
  type SaveMealRecipePreparationOut,
  saveMealRecipePreparationOut,
  type SetMealIntakeIntentInput,
  type SetMealIntakeIntentOut,
  setMealIntakeIntentOut,
} from "@cubby/schemas/meal";
import type { MealKind, MealType } from "@cubby/schemas/meal-classification";
import { type NutritionTotals } from "@cubby/schemas/nutrition";
import {
  type RecipeDecisions,
  type RecipeYield,
  type StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { mealTitleSql } from "~/domains/meal/server/repo/meal-title";
import type { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import {
  calculateFoodAmount,
  type FoodAmountSource,
} from "~/lib/meal-food-nutrition";
import {
  createIntakeClock,
  earliestTransition,
  resolveMealIntake,
  resolvePortionWriteIntent,
} from "~/lib/meal-intake";
import {
  aggregateTotals,
  aggregateEstimates,
  totalsForRead,
  scaleTotals,
} from "~/lib/nutrition-estimates";
import {
  computePhysicalRemainingGrams,
  recipeYieldGramRange,
  recipeYieldGrams,
  totalNetGramsForYieldDetails,
} from "~/lib/preparation-yield";
import { safeConvertAmount } from "~/lib/recipe-costing";
import {
  resolveRecipeServingValue,
  resolveRecipeServingBounds,
} from "~/lib/recipe-servings";
import { servingYieldWarnings } from "~/lib/serving-yield-warnings";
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
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { effectiveMealRecipeTotals, needsLiveDecisionTotals } from "./helpers";

const revisionPortionName = "PreparationRevisionPortion";
const revisionPortion = alias(mealRecipePortion, revisionPortionName);
const preparationRevision = sql<string>`
  encode(sha256(convert_to(jsonb_build_array(
    ${mealRecipe.id}, ${mealRecipe.mealId}, ${mealRecipe.recipeId}, ${mealRecipe.scale},
    ${mealRecipe.estimatedYieldGrams}, ${mealRecipe.actualYieldGrams},
    ${mealRecipe.yieldDetails}, ${mealRecipe.cookNote}, ${mealRecipe.sharedGrams},
    ${mealRecipe.closedAt}, ${mealRecipe.decisions},
    (select jsonb_agg(jsonb_build_array(
      ${revisionPortion.id}, ${revisionPortion.mealId}, ${revisionPortion.ledgerPartyId},
      ${revisionPortion.amountValue}, ${revisionPortion.amountUnit},
      ${revisionPortion.confirmedAt}, ${revisionPortion.intakeIntent}, ${revisionPortion.intakeUpdatedAt}
    ) order by ${revisionPortion.id})
      from ${mealRecipePortion} as ${sql.identifier(revisionPortionName)}
      where ${revisionPortion.mealRecipeId} = ${mealRecipe.id}
        and ${notDeleted(revisionPortion)})
  )::text, 'UTF8')), 'hex')
`;

type PortionRow = {
  id: string;
  targetMealId: string;
  targetMealShortcode: string;
  targetMealDate: string;
  targetMealName: string;
  targetMealType: MealType | null;
  targetMealKind: MealKind;
  ledgerPartyId: string;
  ledgerPartyShortcode: string;
  ledgerPartyName: string;
  ledgerPartyKind: "member" | "guest" | "household";
  amount: MealFoodAmount;
  confirmedAt: Date | null;
  intakeIntent: MealIntakeIntent | null;
  intakeUpdatedAt: Date | null;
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
  const recipeGrams = recipeYieldGramRange(recipeYield);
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
  return scaleTotals(totalsForRead(totals, totalsComputedAt), scale);
};

/** One unscaled batch of a live recipe as an amount source. */
export const recipeAmountSource = async (
  db: Database,
  id: RecipeId,
): Promise<FoodAmountSource> => {
  const [row] = await getDb(db)
    .select({
      servings: recipe.servings,
      yield: recipe.yield,
      totals: recipe.totals,
      totalsComputedAt: recipe.totalsComputedAt,
    })
    .from(recipe)
    .where(and(eq(recipe.id, id), notDeleted(recipe)));
  if (!row) return { kind: "unavailable" };
  return {
    kind: "recipe",
    batch: batchTotalsFor(row.totals, row.totalsComputedAt, 1),
    yieldBasis: yieldBasisFor(null, null, row.yield, 1),
    recipeYield: row.yield,
    ...portionServings(row),
    scale: 1,
  };
};

/**
 * A flat occurrence row's scaled batch totals from its effective stored
 * totals. Affecting decisions require their own published calculation.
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

type PreparationYield = {
  source: Extract<FoodAmountSource, { kind: "recipe" }>;
  nextActualYield: number | null;
  nextYieldDetails: MealRecipeYieldDetails | null;
  nextSharedGrams: number;
};

/** The batch a preparation save leaves behind: its yield facts and amount source. */
const resolvePreparationYield = async (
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
): Promise<PreparationYield> => {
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
  return {
    source: {
      kind: "recipe",
      batch: batchTotalsFor(
        sourceRecipe.totals,
        sourceRecipe.totalsComputedAt,
        occurrence.scale,
      ),
      yieldBasis: yieldBasisFor(
        nextActualYield,
        input.estimatedYieldGrams === undefined
          ? occurrence.estimatedYieldGrams
          : input.estimatedYieldGrams,
        sourceRecipe.yield,
        occurrence.scale,
      ),
      recipeYield: sourceRecipe.yield,
      ...portionServings(sourceRecipe),
      scale: occurrence.scale,
    },
    nextActualYield,
    nextYieldDetails,
    nextSharedGrams:
      input.sharedGrams === undefined
        ? occurrence.sharedGrams
        : input.sharedGrams,
  };
};

/**
 * Confirm the definite shares a preparation assigns do not exceed the actual
 * cooked yield (or the whole batch, when yield is only estimated or missing).
 * Estimated cooked weight is advisory, not evidence of over-allocation, so
 * weight-only amounts are excluded from the check while yield is unknown.
 */
const assertSharesFit = (
  { source, nextActualYield, nextSharedGrams }: PreparationYield,
  finalAmounts: ReadonlyMap<string, MealFoodAmount | null>,
) => {
  const definiteShares = [...finalAmounts.values()].map((amount) => {
    if (
      !amount ||
      (nextActualYield == null &&
        safeConvertAmount(amount, [], "weight").isOk())
    )
      return 0;
    const share = calculateFoodAmount(amount, source).batchShare;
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
};

/** A second helping added to what the person already had from this batch. */
const addServing = (
  prior: MealFoodAmount,
  serving: MealFoodAmount,
  source: FoodAmountSource,
  actualYieldKnown: boolean,
): MealFoodAmount => {
  const round = (value: number) => Number(value.toPrecision(12));
  const total = (a: number, b: number) => round(a + b);
  if (prior.unit.trim().toLowerCase() === serving.unit.trim().toLowerCase())
    return { value: total(prior.value, serving.value), unit: prior.unit };
  const priorGrams = calculateFoodAmount(prior, source).grams;
  const servingGrams = calculateFoodAmount(serving, source).grams;
  if (priorGrams == null || servingGrams == null)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This person already has ${prior.value} ${prior.unit} from this batch, which cannot be added to ${serving.unit}. Log it in ${prior.unit}, or edit that portion.`,
    );
  const combinedGrams = total(priorGrams, servingGrams);
  if (!actualYieldKnown) {
    const nonWeight = safeConvertAmount(prior, [], "weight").isErr()
      ? { amount: prior, grams: priorGrams }
      : safeConvertAmount(serving, [], "weight").isErr()
        ? { amount: serving, grams: servingGrams }
        : null;
    if (nonWeight && nonWeight.grams > 0 && nonWeight.amount.value > 0) {
      const gramsPerUnit = nonWeight.grams / nonWeight.amount.value;
      return {
        value: round(combinedGrams / gramsPerUnit),
        unit: nonWeight.amount.unit,
      };
    }
  }
  return { value: combinedGrams, unit: "g" };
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
 * What a `set` change does to a portion the same person already has from this
 * batch at that meal: overwrite it, refuse, or count it as another helping.
 */
type ExistingPortionPolicy = "replace" | "reject" | "serveMore";

type SavedPreparation = {
  preparation: SaveMealRecipePreparationOut;
  /** Stored result of each `set` change, in input order. */
  portions: { amount: MealFoodAmount; accumulated: boolean }[];
};

/**
 * Save the preparation facts for one MealRecipe occurrence. Portions are keyed
 * by target meal and eater; all writes and every affected meal audit happen in
 * one transaction so a reassignment cannot leave either meal with a half view.
 */
export const saveMealRecipePreparation = (
  db: Database,
  input: SaveMealRecipePreparationInput,
  actor: ActorContext,
): Promise<SaveMealRecipePreparationOut> =>
  withTransaction(
    db,
    async (tx) =>
      (await saveMealRecipePreparationTx(tx, input, actor, "replace"))
        .preparation,
  );

export const saveMealRecipePreparationTx = async (
  tx: DrizzleTransaction,
  input: SaveMealRecipePreparationInput,
  actor: ActorContext,
  onExisting: ExistingPortionPolicy,
): Promise<SavedPreparation> => {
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
    .where(and(eq(mealRecipe.id, input.mealRecipeId), notDeleted(mealRecipe)));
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
    .select({ id: meal.id, date: meal.date, mealType: meal.mealType })
    .from(meal)
    .where(and(inArray(meal.id, mealIds), notDeleted(meal)))
    .orderBy(meal.id)
    .for("key share");
  if (lockedMeals.length !== mealIds.length)
    throw createAppError(
      "MEAL_NOT_FOUND",
      "A source or target meal is no longer live.",
    );
  const mealById = new Map(lockedMeals.map((row) => [row.id, row]));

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
  if (onExisting === "serveMore" && occurrence.closedAt != null)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This batch is already marked finished. Reopen it or log a new batch.",
    );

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
      intakeIntent: mealRecipePortion.intakeIntent,
      intakeUpdatedAt: mealRecipePortion.intakeUpdatedAt,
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
  if (input.expectedRevision !== undefined) {
    const [current] = await tx
      .select({ revision: preparationRevision })
      .from(mealRecipe)
      .where(eq(mealRecipe.id, occurrence.id));
    if (current?.revision !== input.expectedRevision) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This preparation changed while you were editing it. Reload the preparation before saving.",
      );
    }
  }
  const existingByTargetEater = new Map(
    existing.map((portion) => [
      `${portion.mealId}:${portion.ledgerPartyId}`,
      portion,
    ]),
  );
  const clock = createIntakeClock();
  const nextYield = await resolvePreparationYield(tx, occurrence, input);
  const { nextActualYield, nextYieldDetails, nextSharedGrams } = nextYield;
  /** Recorded as eaten. An elapsed plan is only assumed eaten, so it is not. */
  const recordedEaten = (
    targetId: MealId,
    portion: {
      intakeIntent: MealIntakeIntent | null;
      confirmedAt?: Date | null;
    },
  ) => {
    const target = mealById.get(targetId)!;
    return (
      resolveMealIntake({
        mealDate: target.date,
        mealType: target.mealType,
        intakeIntent: portion.intakeIntent,
        confirmedAt: portion.confirmedAt,
        asOf: clock.asOf,
        today: clock.today,
      }).state === "logged"
    );
  };
  const writes = input.changes.map((change, index) => {
    if (change.action === "remove") return null;
    const targetId = targetIds[index]!;
    const party = parties[index]!;
    const prior = existingByTargetEater.get(`${targetId}:${party.id}`);
    if (prior && onExisting === "reject")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This serving already exists. Open the meal to edit it.",
      );
    if (onExisting === "serveMore" && prior?.intakeIntent === "skipped")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This portion was skipped. Open the meal to change its intake status.",
      );
    if (
      onExisting === "serveMore" &&
      prior?.intakeIntent === null &&
      !recordedEaten(targetId, prior)
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This serving has no recorded intake status. Open the meal to review it before adding another helping.",
      );
    const intent = resolvePortionWriteIntent({
      explicitIntent: change.intakeIntent,
      legacyConfirmed: change.confirmed,
      // Another helping has its own intent; only an edit keeps the old one.
      priorIntent: onExisting === "serveMore" ? undefined : prior?.intakeIntent,
      mealDate: mealById.get(targetId)!.date,
      asOf: clock.asOf,
      today: clock.today,
    });
    // A newly logged amount supersedes an explicitly planned serving.
    if (
      onExisting !== "serveMore" ||
      !prior?.amount ||
      !recordedEaten(targetId, prior)
    )
      return { intent, amount: change.amount, accumulated: false };
    if (!recordedEaten(targetId, { intakeIntent: intent }))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This person already ate from this batch at that meal. Plan the next serving for another meal.",
      );
    return {
      intent:
        prior.intakeIntent === "logged" || intent === "logged"
          ? ("logged" as const)
          : intent,
      amount: addServing(
        prior.amount,
        change.amount,
        nextYield.source,
        nextYield.nextActualYield != null,
      ),
      accumulated: true,
    };
  });
  const finalAmounts = new Map<string, MealFoodAmount | null>(
    existing.flatMap((portion) =>
      portion.intakeIntent === "skipped"
        ? []
        : [[`${portion.mealId}:${portion.ledgerPartyId}`, portion.amount]],
    ),
  );
  for (const [index, write] of writes.entries()) {
    const key = `${targetIds[index]!}:${parties[index]!.id}`;
    if (!write || write.intent === "skipped") finalAmounts.delete(key);
    else finalAmounts.set(key, write.amount);
  }
  assertSharesFit(nextYield, finalAmounts);

  const now = clock.asOf;
  for (const [index, write] of writes.entries()) {
    const targetId = targetIds[index]!;
    const party = parties[index]!;
    const prior = existingByTargetEater.get(`${targetId}:${party.id}`);
    if (!write) {
      if (prior)
        await tx
          .update(mealRecipePortion)
          .set({ deletedAt: now })
          .where(eq(mealRecipePortion.id, prior.id));
      continue;
    }
    const { intent: nextIntent } = write;
    // Confirmation is the consumed-at fact, not the last time this form was
    // saved. A later amount correction must not rewrite when it was consumed.
    const confirmedAt =
      nextIntent === "logged"
        ? (prior?.confirmedAt ?? now)
        : nextIntent === "planned" || nextIntent === "skipped"
          ? null
          : (prior?.confirmedAt ?? null);
    const intentChanged = !prior || nextIntent !== prior.intakeIntent;
    const intakeUpdatedAt = intentChanged
      ? now
      : (prior?.intakeUpdatedAt ?? null);
    if (prior)
      await tx
        .update(mealRecipePortion)
        .set({
          ...amountToColumns(write.amount),
          confirmedAt,
          intakeIntent: nextIntent,
          intakeUpdatedAt,
          deletedAt: null,
        })
        .where(eq(mealRecipePortion.id, prior.id));
    else
      await tx.insert(mealRecipePortion).values({
        mealRecipeId: occurrence.id,
        mealId: targetId,
        ledgerPartyId: party.id,
        ...amountToColumns(write.amount),
        confirmedAt,
        intakeIntent: nextIntent,
        intakeUpdatedAt: now,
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
  return {
    preparation: saveMealRecipePreparationOut.parse({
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
    }),
    portions: writes.flatMap((write) =>
      write ? [{ amount: write.amount, accumulated: write.accumulated }] : [],
    ),
  };
};

/**
 * Override the intake intent (`logged` | `planned` | `skipped`) of one live
 * recipe portion without rewriting its amount or other portions.
 */
export const setMealRecipePortionIntakeIntent = async (
  db: Database,
  input: Extract<SetMealIntakeIntentInput, { entryKind: "recipePortion" }>,
  actor: ActorContext,
  asOf?: Date,
): Promise<SetMealIntakeIntentOut> =>
  withTransaction(db, async (tx) => {
    const clock = createIntakeClock(asOf);
    const [eater] = await lockLedgerPartiesForReference(tx, [
      input.ledgerPartyId,
    ]);
    if (!eater || eater.kind === "household")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The household ledger party cannot be a meal eater.",
      );
    const targetMealId = await resolveOrThrow(tx, "meal", input.mealId);
    const [candidateOccurrence] = await tx
      .select({ id: mealRecipe.id, mealId: mealRecipe.mealId })
      .from(mealRecipe)
      .where(
        and(eq(mealRecipe.id, input.mealRecipeId), notDeleted(mealRecipe)),
      );
    if (!candidateOccurrence)
      throw createAppError("MEAL_RECIPE_NOT_FOUND", "Meal recipe not found");

    const mealIds = [
      ...new Set([candidateOccurrence.mealId, targetMealId]),
    ].sort();
    const lockedMeals = await tx
      .select({ id: meal.id, date: meal.date, mealType: meal.mealType })
      .from(meal)
      .where(and(inArray(meal.id, mealIds), notDeleted(meal)))
      .orderBy(meal.id)
      .for("key share");
    if (lockedMeals.length !== mealIds.length)
      throw createAppError(
        "MEAL_NOT_FOUND",
        "A source or target meal is no longer live.",
      );
    const targetMeal = lockedMeals.find((row) => row.id === targetMealId);
    if (!targetMeal) throw createAppError("MEAL_NOT_FOUND", "Meal not found");

    const [occurrence] = await tx
      .select({
        id: mealRecipe.id,
        mealId: mealRecipe.mealId,
        recipeId: mealRecipe.recipeId,
        scale: mealRecipe.scale,
        estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
        actualYieldGrams: mealRecipe.actualYieldGrams,
        yieldDetails: mealRecipe.yieldDetails,
        sharedGrams: mealRecipe.sharedGrams,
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
        intakeIntent: mealRecipePortion.intakeIntent,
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
    const targetPortion = existing.find(
      (row) => row.mealId === targetMealId && row.ledgerPartyId === eater.id,
    );
    if (!targetPortion)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This recipe portion is no longer available. Refresh the meal.",
      );

    // Restoring a previously skipped portion must still respect actual cooked yield.
    if (
      targetPortion.intakeIntent === "skipped" &&
      input.intakeIntent !== "skipped"
    ) {
      const finalAmounts = new Map<string, MealFoodAmount | null>();
      for (const portion of existing) {
        const effectiveIntent =
          portion.id === targetPortion.id
            ? input.intakeIntent
            : portion.intakeIntent;
        if (effectiveIntent !== "skipped") {
          finalAmounts.set(
            `${portion.mealId}:${portion.ledgerPartyId}`,
            portion.amount,
          );
        }
      }
      assertSharesFit(
        await resolvePreparationYield(tx, occurrence, {
          mealRecipeId: occurrence.id,
          changes: [],
        }),
        finalAmounts,
      );
    }

    const confirmedAt =
      input.intakeIntent === "logged"
        ? (targetPortion.confirmedAt ?? clock.asOf)
        : null;
    await tx
      .update(mealRecipePortion)
      .set({
        intakeIntent: input.intakeIntent,
        intakeUpdatedAt: clock.asOf,
        confirmedAt,
      })
      .where(eq(mealRecipePortion.id, targetPortion.id));

    for (const affectedMealId of mealIds) {
      await logAuditEntry(tx, actor, {
        entityKind: "meal",
        entityId: affectedMealId,
        action: "update",
      });
    }

    const resolved = resolveMealIntake({
      mealDate: targetMeal.date,
      mealType: targetMeal.mealType,
      intakeIntent: input.intakeIntent,
      confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    return setMealIntakeIntentOut.parse({
      entryKind: "recipePortion",
      mealId: input.mealId,
      id: null,
      mealRecipeId: input.mealRecipeId,
      ledgerPartyId: input.ledgerPartyId,
      intakeIntent: input.intakeIntent,
      intakeState: resolved.state,
      intakeSource: resolved.source,
      intakeUpdatedAt: clock.asOf,
      nextTransitionAt: resolved.nextTransitionAt,
    });
  });

const preparationWarnings = (preparation: {
  scale: number;
  estimatedYieldGrams: number | null;
  actualYieldGrams: number | null;
  yieldBasis: MealPreparationYieldBasis;
  recipeYield: RecipeYield | null;
  recipeServings: number | null;
  portions: readonly Pick<PortionRow, "amount">[];
}) => {
  const servings = resolveRecipeServingValue({
    servings: preparation.recipeServings,
    yield: preparation.recipeYield,
  });
  const recipeGrams = recipeYieldGrams(preparation.recipeYield);
  return servingYieldWarnings({
    servings: servings && servings * preparation.scale,
    yieldGrams: preparation.yieldBasis.lowerGrams,
    actualYieldGrams: preparation.actualYieldGrams,
    expectedYieldGrams:
      preparation.estimatedYieldGrams ??
      (recipeGrams == null ? null : recipeGrams * preparation.scale),
    portionedByWeight: preparation.portions.some(({ amount }) =>
      safeConvertAmount(amount, [], "weight").isOk(),
    ),
  });
};

/**
 * One directional read: a meal is relevant if it prepared an occurrence OR
 * receives one of its portions. Source summaries and target totals then use
 * their own directions so a same-meal portion cannot be counted twice.
 */
const getMealPreparationsRaw = async (
  db: Database,
  input: GetMealPreparationsInput,
  recipeCosting?: Pick<RecipeCostingService, "computeTotalsWithDecisions">,
  asOf?: Date,
): Promise<GetMealPreparationsOut> => {
  const clock = createIntakeClock(asOf);
  const requestedMealId = await resolveOrThrow(db, "meal", input.mealId);
  const targetMeal = alias(meal, "MealRecipePortionTargetMeal");
  const rows = await getDb(db)
    .select({
      mealRecipeId: mealRecipe.id,
      revision: preparationRevision,
      sourceMealId: meal.id,
      sourceMealShortcode: meal.shortcode,
      sourceMealDate: meal.date,
      sourceMealName: mealTitleSql(),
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
      targetMealName: mealTitleSql(targetMeal),
      targetMealType: targetMeal.mealType,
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
      intakeIntent: mealRecipePortion.intakeIntent,
      intakeUpdatedAt: mealRecipePortion.intakeUpdatedAt,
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
      revision: string;
      sourceMealId: string;
      recipeInternalId: RecipeId;
      sourceMeal: { id: string; date: string; displayName: string };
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
      recipeServingsUpper?: number;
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
        revision: row.revision,
        sourceMealId: row.sourceMealId,
        recipeInternalId: row.recipeInternalId,
        sourceMeal: {
          id: parseShortcodeFor("meal", row.sourceMealShortcode),
          date: row.sourceMealDate,
          displayName: row.sourceMealName,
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
        recipeServings: resolveRecipeServingValue({
          servings: row.recipeServings,
          yield: row.recipeYield,
        }),
        recipeServingsUpper: resolveRecipeServingBounds({
          servings: row.recipeServings,
          yield: row.recipeYield,
        })?.upper,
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
        targetMealType: row.targetMealType,
        targetMealKind: row.targetMealKind,
        ledgerPartyId: row.ledgerPartyId,
        ledgerPartyShortcode: row.ledgerPartyShortcode,
        ledgerPartyName: row.ledgerPartyName,
        ledgerPartyKind: row.ledgerPartyKind,
        amount: row.amount,
        confirmedAt: row.confirmedAt,
        intakeIntent: row.intakeIntent,
        intakeUpdatedAt: row.intakeUpdatedAt,
      });
    }
  }

  // Only occurrences without published totals for their decisions need a
  // live engine call.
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
  const pendingTransitions: Array<Date | null> = [];
  const outputPreparations = [...preparations.values()].map((preparation) => {
    const preparedHere = preparation.sourceMealId === requestedMealId;
    const calculated = preparation.portions.map((portion) => ({
      portion,
      intake: resolveMealIntake({
        mealDate: portion.targetMealDate,
        mealType: portion.targetMealType,
        intakeIntent: portion.intakeIntent,
        confirmedAt: portion.confirmedAt,
        asOf: clock.asOf,
        today: clock.today,
      }),
      result: calculateFoodAmount(portion.amount, {
        kind: "recipe",
        batch: preparation.totals,
        yieldBasis: preparation.yieldBasis,
        recipeYield: preparation.recipeYield,
        servings: preparation.recipeServings,
        servingsUpper: preparation.recipeServingsUpper,
        scale: preparation.scale,
      }),
    }));
    const sumGrams = (entries: typeof calculated) =>
      entries.some(({ result }) => result.grams == null)
        ? null
        : entries.reduce((sum, { result }) => sum + (result.grams ?? 0), 0);
    const activeCalculated = calculated.filter(
      ({ intake }) => intake.countsAsProjected,
    );
    const assignedGrams = sumGrams(activeCalculated);
    const consumedGrams = sumGrams(
      calculated.filter(({ intake }) => intake.countsAsActual),
    );
    const confirmedGrams = sumGrams(
      calculated.filter(({ intake }) => intake.state === "logged"),
    );
    const assignedShare = aggregateEstimates(
      activeCalculated.map(({ result }) => result.batchShare),
    );
    const physicalRemainingGrams =
      preparation.yieldBasis.upperGrams != null
        ? null
        : computePhysicalRemainingGrams({
            producedGrams: preparation.yieldBasis.lowerGrams,
            consumedGrams,
            sharedGrams: preparation.sharedGrams,
          });
    const portions = calculated.map(({ portion, intake, result }) => {
      const { totals } = result;
      const servedHere = portion.targetMealId === requestedMealId;
      pendingTransitions.push(intake.nextTransitionAt);
      if (servedHere) {
        if (intake.countsAsProjected) {
          projectedCount += 1;
          projectedTotals.push(totals);
        }
        if (intake.countsAsActual) {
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
          displayName: portion.targetMealName,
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
        intakeIntent: intake.intent,
        intakeState: intake.state,
        intakeSource: intake.source,
        nextTransitionAt: intake.nextTransitionAt,
        servedHere,
        totals,
      };
    });
    return {
      mealRecipeId: preparation.mealRecipeId,
      revision: preparation.revision,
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
      recipeServingsUpper: preparation.recipeServingsUpper,
      warnings: preparationWarnings(preparation),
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
    asOf: clock.asOf,
    nextTransitionAt: earliestTransition(pendingTransitions),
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
  asOf?: Date,
): Promise<GetMealPreparationsOut> =>
  getMealPreparationsRaw(db, input, recipeCosting, asOf);

function portionServings(
  recipe: Parameters<typeof resolveRecipeServingBounds>[0],
) {
  const bounds = resolveRecipeServingBounds(recipe);
  return { servings: bounds?.lower ?? null, servingsUpper: bounds?.upper };
}
