import type { CoachingProgramOut } from "@cubby/schemas/coaching";
import {
  diaryRecipeUsageLimit,
  RECENT_FOOD_WINDOW_DAYS,
  type DiaryTargets,
} from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { LEFTOVER_WINDOW_DAYS } from "@cubby/schemas/values/client-constants";
import type { z } from "zod";

import { createPostgresCoachingRepository } from "~/domains/coaching/server/repo/coaching";
import { createDefaultCoachingService } from "~/domains/coaching/server/service/coaching.service";
import { diaryContract } from "~/domains/diary/diary.contract";
import {
  logDiaryFoodsTx,
  logDiaryRecipeTx,
  moveDiaryEntryTx,
  saveDiaryPreparationTx,
} from "~/domains/diary/server/repo/move";
import {
  readFoodHistoryRows,
  readDiaryFoodRows,
  readStockCounts,
  readUsualServingRows,
} from "~/domains/diary/server/repo/reads";
import {
  readMealRecipeRows,
  readPersonRecipeRows,
  readRecentPreparations,
  readRecipeBases,
} from "~/domains/diary/server/repo/recipe-reads";
import { readRecipeUsages } from "~/domains/diary/server/repo/recipe-usages";
import {
  buildDiaryDayRecordState,
  buildDiaryWeekInsights,
} from "~/domains/diary/server/service/diary-insights";
import {
  type DiaryDayCoaching,
  diaryDay,
  editImpactPeople,
  findCombinations,
  rankFoodSuggestions,
  rankRecipeSuggestions,
  recentFoods,
  summarizeHistory,
  usualAmounts,
} from "~/domains/diary/server/service/diary.service";
import { requireHealthAccess } from "~/domains/health/server/repo/archive";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { resolveUsdaSources } from "~/domains/meal/server/repo/food";
import {
  currentFoodKcal,
  getNutritionRange,
} from "~/domains/meal/server/service/meal-nutrition.service";
import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import { withTransaction } from "~/server/db/helpers/core";
import { AppError, createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

type DiaryInput<Member extends keyof typeof diaryContract.ops> = z.output<
  (typeof diaryContract.ops)[Member]["input"]
>;

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** Personalization looks back this far from the logged day. */
const SUGGESTION_WINDOW_DAYS = 90;
/** A food eaten rarely still has a usual amount within a year. */
const USUAL_AMOUNT_WINDOW_DAYS = 365;

const NO_COACHING: DiaryDayCoaching = { review: null, targets: null };

function targetsOn(
  date: string,
  periods: readonly CoachingProgramOut[],
): DiaryTargets | null {
  const period = periods.find(
    (candidate) =>
      candidate.effectiveFrom <= date &&
      (candidate.effectiveTo == null || candidate.effectiveTo >= date),
  );
  if (!period?.activeTargetKcal) return null;
  const weekday = WEEKDAY_KEYS[new Date(`${date}T00:00:00Z`).getUTCDay()]!;
  const split = period.activeMacroTargets?.byDay[weekday];
  return split
    ? {
        kcal: split.kcal,
        protein: split.proteinG,
        carbs: split.carbsG,
        fat: split.fatG,
      }
    : { kcal: period.activeTargetKcal, protein: null, carbs: null, fat: null };
}

/**
 * Stored completeness reviews and target periods, when the caller may read
 * this person's coaching data. Access or membership refusals mean "no
 * coaching" for the diary, never a failed week.
 */
async function readDiaryCoaching(
  context: AuthenticatedOperationContext,
  ledgerPartyId: LedgerPartyShortcode,
  from: string,
  to: string,
): Promise<(date: string) => DiaryDayCoaching> {
  try {
    const repo = createPostgresCoachingRepository(context.db);
    const member = await repo.resolveMember(
      context.actorContext,
      ledgerPartyId,
    );
    await requireHealthAccess(
      context.db,
      context.actorContext,
      member.id,
      "read",
    );
    const [program, reviews] = await Promise.all([
      createDefaultCoachingService(context.db, context.usdaClient).getProgram(
        context.actorContext,
        { memberId: ledgerPartyId, includeHistory: true },
      ),
      repo.listDayReviews(member.id, from, to),
    ]);
    const reviewByDate = new Map(reviews.map((row) => [row.date, row]));
    return (date) => {
      const review = reviewByDate.get(date);
      return {
        review: review
          ? {
              completeness: review.completeness,
              note: review.note,
              reviewedAt: review.reviewedAt,
            }
          : null,
        targets: targetsOn(date, program.history),
      };
    };
  } catch (error) {
    if (error instanceof AppError) return () => NO_COACHING;
    throw error;
  }
}

export async function diaryWeek(
  context: AuthenticatedOperationContext,
  input: DiaryInput<"week">,
) {
  await resolveOrThrow(context.db, "ledgerParty", input.ledgerPartyId);
  const clock = createIntakeClock();
  const to = shiftPlainDate(input.from, 6);
  const [byDate, coaching] = await Promise.all([
    getNutritionRange(context.db, context.usdaClient, input.from, to, {
      asOf: clock.asOf,
      recipeCosting: context.services.recipeCosting,
    }),
    readDiaryCoaching(context, input.ledgerPartyId, input.from, to),
  ]);
  const days = Array.from({ length: 7 }, (_, offset) => {
    const date = shiftPlainDate(input.from, offset);
    const day = diaryDay({
      date,
      summary: byDate.get(date),
      ledgerPartyId: input.ledgerPartyId,
      mealTypeByMealId: new Map(
        byDate
          .get(date)
          ?.meals.map((row) => [
            row.id,
            fieldValueOf(row.fields.mealType) ?? null,
          ]),
      ),
      coaching: coaching(date),
    });
    return {
      ...day,
      recordState: buildDiaryDayRecordState(day, clock.today),
    };
  });
  const transitions = [...byDate.values()]
    .flatMap((summary) =>
      summary.people
        .filter((person) => person.eater.id === input.ledgerPartyId)
        .map((person) => person.nextTransitionAt),
    )
    .filter((value): value is Date => value != null)
    .sort((a, b) => a.getTime() - b.getTime());
  return {
    ledgerPartyId: input.ledgerPartyId,
    from: input.from,
    to,
    today: clock.today,
    asOf: clock.asOf,
    nextTransitionAt: transitions[0] ?? null,
    days,
    insights: buildDiaryWeekInsights(days, clock.today),
  };
}

export async function diarySuggestions(
  context: AuthenticatedOperationContext,
  input: DiaryInput<"suggestions">,
) {
  const partyId = await resolveOrThrow(
    context.db,
    "ledgerParty",
    input.ledgerPartyId,
  );
  const clock = createIntakeClock();
  const date = input.date ?? clock.today;
  const windowFrom = shiftPlainDate(date, -SUGGESTION_WINDOW_DAYS);
  const window = { ledgerPartyId: partyId, from: windowFrom, to: date, clock };
  const [rows, recipeRows] = await Promise.all([
    readDiaryFoodRows(context.db, window),
    readPersonRecipeRows(context.db, window),
  ]);
  const ranked = rankFoodSuggestions({
    rows,
    ledgerPartyId: input.ledgerPartyId,
    mealType: input.mealType,
    date,
    limit: input.limit,
  });
  const rankedRecipes = rankRecipeSuggestions({
    rows: recipeRows,
    mealType: input.mealType,
    date,
    limit: input.limit,
  });
  const recipeIds = rankedRecipes.map((ranked) => ranked.recipeRowId);
  const [stock, preparations, bases] = await Promise.all([
    readStockCounts(context.db, {
      productIds: ranked.flatMap((food) =>
        food.source.sourceKind === "product" ? [food.source.productId] : [],
      ),
      ingredientIds: ranked.flatMap((food) =>
        food.source.sourceKind === "ingredient"
          ? [food.source.ingredientId]
          : [],
      ),
    }),
    readRecentPreparations(context.db, {
      recipeIds,
      from: shiftPlainDate(date, -LEFTOVER_WINDOW_DAYS),
      to: date,
    }),
    readRecipeBases(context.db, recipeIds),
  ]);
  const foods = ranked.map((food) => {
    const entries =
      food.source.sourceKind === "product"
        ? (stock.byProduct.get(food.source.productId) ?? 0)
        : food.source.sourceKind === "ingredient"
          ? (stock.byIngredient.get(food.source.ingredientId) ?? 0)
          : null;
    return {
      ...food,
      inventory:
        entries == null ? null : { onHand: entries > 0, stockEntries: entries },
    };
  });
  return {
    ledgerPartyId: input.ledgerPartyId,
    mealType: input.mealType,
    date,
    windowFrom,
    windowTo: date,
    foods,
    combinations: findCombinations({
      rows,
      ledgerPartyId: input.ledgerPartyId,
      mealType: input.mealType,
      date,
    }),
    recipeSuggestions: rankedRecipes.map(({ recipeRowId, suggestion }) => ({
      ...suggestion,
      baseRecipeId: bases.get(recipeRowId) ?? suggestion.recipeId,
      recentPreparations: preparations.get(recipeRowId) ?? [],
      recentPreparation: preparations.get(recipeRowId)?.[0] ?? null,
    })),
  };
}

export async function diaryRecentFoods(
  context: AuthenticatedOperationContext,
  input: DiaryInput<"recentFoods">,
) {
  const clock = createIntakeClock();
  const windowTo = input.date ?? clock.today;
  const windowFrom = shiftPlainDate(windowTo, -RECENT_FOOD_WINDOW_DAYS);
  const window = { from: windowFrom, to: windowTo, mealType: input.mealType };
  const [foods, recipes] = await Promise.all([
    readDiaryFoodRows(context.db, { ...window, clock }),
    readMealRecipeRows(context.db, window),
  ]);
  return {
    windowFrom,
    windowTo,
    ...recentFoods({ foods, recipes, ledgerPartyId: input.ledgerPartyId }),
  };
}

export async function diaryUsualAmounts(
  context: AuthenticatedOperationContext,
  input: DiaryInput<"usualAmounts">,
) {
  const clock = createIntakeClock();
  const rows = await readUsualServingRows(context.db, {
    subjects: input.subjects,
    ledgerPartyIds: input.ledgerPartyIds,
    from: shiftPlainDate(clock.today, -USUAL_AMOUNT_WINDOW_DAYS),
    to: clock.today,
    clock,
  });
  return {
    amounts: usualAmounts({ ...input, rows, today: clock.today }),
  };
}

const distinctRecipes = (usages: readonly { recipeId: string }[]) =>
  new Set(usages.map((usage) => usage.recipeId)).size;

/** Members whose diary the caller may read; refusals narrow the breakdown. */
async function readableMembers(
  context: AuthenticatedOperationContext,
  eaterIds: readonly LedgerPartyShortcode[],
): Promise<Set<string>> {
  const readable = new Set<string>();
  for (const eaterId of eaterIds)
    try {
      await requireHealthAccess(
        context.db,
        context.actorContext,
        await resolveOrThrow(context.db, "ledgerParty", eaterId),
        "read",
      );
      readable.add(eaterId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  return readable;
}

/** What restating a food's calories would touch. Reads only. */
export async function diaryFoodEditImpact(
  context: AuthenticatedOperationContext,
  input: DiaryInput<"foodEditImpact">,
) {
  if (!(await currentMemberLedgerParty(context.db, context.actorContext)))
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Only a household member can review who ate a food.",
    );
  const clock = createIntakeClock();
  const [{ rows }, usages] = await Promise.all([
    readFoodHistoryRows(context.db, {
      subject: input.subject,
      to: clock.today,
      clock,
    }),
    readRecipeUsages(context.db, input.subject),
  ]);
  const people = editImpactPeople(
    rows,
    await readableMembers(context, [
      ...new Set(rows.map((row) => row.eaterId)),
    ]),
  );
  const proposal =
    input.proposedKcalPer100g != null
      ? {
          kcal: input.proposedKcalPer100g,
          kcalUpper: undefined,
          amount: { value: 100, unit: "g" },
          unitLabel: "100 g" as const,
        }
      : input.proposedKcalPerServing != null
        ? {
            kcal: input.proposedKcalPerServing,
            kcalUpper: input.proposedKcalPerServingUpper,
            amount: { value: 1, unit: "serving" },
            unitLabel: "serving" as const,
          }
        : null;
  const currentKcal = proposal
    ? await currentFoodKcal(
        context.db,
        context.usdaClient,
        input.subject,
        proposal.amount,
      )
    : null;
  const deltaLower =
    proposal && currentKcal
      ? proposal.kcal - (currentKcal.upper ?? currentKcal.lower)
      : null;
  const deltaUpper =
    proposal && currentKcal
      ? (proposal.kcalUpper ?? proposal.kcal) - currentKcal.lower
      : null;
  // A recipe that uses the food outright outranks one that only offers it.
  const byRecipe = new Map<string, (typeof usages)[number]>();
  for (const usage of usages)
    if (usage.role === "primary" || !byRecipe.has(usage.recipeId))
      byRecipe.set(usage.recipeId, usage);
  return {
    subject: input.subject,
    ...people,
    usedInRecipes: [...byRecipe.values()]
      .slice(0, diaryRecipeUsageLimit)
      .map(({ recipeId, name, role }) => ({ recipeId, name, role })),
    usedInRecipeCount: byRecipe.size,
    estimatedKcalDelta: proposal && {
      currentKcalPerUnit: currentKcal?.lower ?? null,
      ...(currentKcal?.upper != null
        ? { currentKcalPerUnitUpper: currentKcal.upper }
        : {}),
      proposedKcalPerUnit: proposal.kcal,
      ...(proposal.kcalUpper != null
        ? { proposedKcalPerUnitUpper: proposal.kcalUpper }
        : {}),
      deltaKcalPerUnit: deltaLower,
      ...(deltaUpper != null && deltaUpper !== deltaLower
        ? { deltaKcalPerUnitUpper: deltaUpper }
        : {}),
      unitLabel: proposal.unitLabel,
    },
    coachingTargetsPreserved: true as const,
  };
}

export async function diaryFoodHistory(
  context: AuthenticatedOperationContext,
  input: DiaryInput<"foodHistory">,
) {
  const clock = createIntakeClock();
  const windowFrom = shiftPlainDate(clock.today, -(input.days - 1));
  const ledgerPartyId = input.ledgerPartyId
    ? await resolveOrThrow(context.db, "ledgerParty", input.ledgerPartyId)
    : undefined;
  const [{ name, rows }, usages] = await Promise.all([
    readFoodHistoryRows(context.db, {
      subject: input.subject,
      ledgerPartyId,
      from: windowFrom,
      to: clock.today,
      clock,
    }),
    readRecipeUsages(context.db, input.subject),
  ]);
  return {
    subject: input.subject,
    name,
    windowFrom,
    windowTo: clock.today,
    people: summarizeHistory({
      rows,
      windowDays: input.days,
      entriesPerPerson: input.entriesPerPerson,
    }),
    usedInRecipes: usages.slice(0, diaryRecipeUsageLimit),
    usedInRecipeCount: distinctRecipes(usages),
  };
}

export const diaryHandlers = implementOperationDomain(diaryContract, {
  week: diaryWeek,
  log: async (context, input) => {
    const sources = await resolveUsdaSources(input.entries, context.usdaClient);
    return withTransaction(context.db, async (tx) => {
      const result = await logDiaryFoodsTx(
        tx,
        input,
        context.actorContext,
        context.usdaClient,
        sources,
      );
      await recordChange(tx, { kind: "source", categories: ["meal"] });
      return result;
    });
  },
  savePreparation: (context, input) =>
    withTransaction(context.db, async (tx) => {
      const result = await saveDiaryPreparationTx(
        tx,
        input,
        context.actorContext,
      );
      await recordChange(tx, { kind: "source", categories: ["meal"] });
      return result;
    }),
  logRecipe: (context, input) =>
    withTransaction(context.db, async (tx) => {
      const result = await logDiaryRecipeTx(tx, input, context.actorContext);
      await recordChange(tx, { kind: "source", categories: ["meal"] });
      return result;
    }),
  move: (context, input) =>
    withTransaction(context.db, async (tx) => {
      const result = await moveDiaryEntryTx(tx, input, context.actorContext);
      await recordChange(tx, {
        kind: "source",
        categories: ["meal"],
      });
      return result;
    }),
  suggestions: diarySuggestions,
  recentFoods: diaryRecentFoods,
  usualAmounts: diaryUsualAmounts,
  foodHistory: diaryFoodHistory,
  foodEditImpact: diaryFoodEditImpact,
});
