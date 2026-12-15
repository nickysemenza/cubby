import type { CoachingProgramOut } from "@cubby/schemas/coaching";
import type { DiaryTargets } from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { z } from "zod";

import { diaryContract } from "~/contracts/diary.contract";
import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import { withTransaction } from "~/server/db/helpers/core";
import { createPostgresCoachingRepository } from "~/server/domains/coaching/repo/coaching";
import { createDefaultCoachingService } from "~/server/domains/coaching/service/coaching.service";
import {
  logDiaryFoodsTx,
  moveDiaryEntryTx,
  saveDiaryPreparationTx,
} from "~/server/domains/diary/repo/move";
import {
  readFoodHistoryRows,
  readPersonFoodRows,
  readStockCounts,
} from "~/server/domains/diary/repo/reads";
import {
  type DiaryDayCoaching,
  diaryDay,
  findCombinations,
  rankFoodSuggestions,
  summarizeHistory,
} from "~/server/domains/diary/service/diary.service";
import { requireHealthAccess } from "~/server/domains/health/repo/archive";
import { getNutritionRange } from "~/server/domains/meal/service/meal-nutrition.service";
import { AppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

type DiaryContext = AuthenticatedOperationContext;
type DiaryInput<Member extends keyof typeof diaryContract.ops> = z.output<
  (typeof diaryContract.ops)[Member]["input"]
>;

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** Personalization looks back this far from the logged day. */
const SUGGESTION_WINDOW_DAYS = 90;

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
  context: DiaryContext,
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
  context: DiaryContext,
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
    return diaryDay({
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
  };
}

export async function diarySuggestions(
  context: DiaryContext,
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
  const rows = await readPersonFoodRows(context.db, {
    ledgerPartyId: partyId,
    from: windowFrom,
    to: date,
    clock,
  });
  const ranked = rankFoodSuggestions({
    rows,
    ledgerPartyId: input.ledgerPartyId,
    mealType: input.mealType,
    date,
    limit: input.limit,
    stock: () => null,
  });
  const stock = await readStockCounts(context.db, {
    productIds: ranked.flatMap((food) =>
      food.source.sourceKind === "product" ? [food.source.productId] : [],
    ),
    ingredientIds: ranked.flatMap((food) =>
      food.source.sourceKind === "ingredient" ? [food.source.ingredientId] : [],
    ),
  });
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
  };
}

export async function diaryFoodHistory(
  context: DiaryContext,
  input: DiaryInput<"foodHistory">,
) {
  const clock = createIntakeClock();
  const windowFrom = shiftPlainDate(clock.today, -(input.days - 1));
  const ledgerPartyId = input.ledgerPartyId
    ? await resolveOrThrow(context.db, "ledgerParty", input.ledgerPartyId)
    : undefined;
  const { name, rows } = await readFoodHistoryRows(context.db, {
    subject: input.subject,
    ledgerPartyId,
    from: windowFrom,
    to: clock.today,
    clock,
  });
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
  };
}

export const diaryHandlers = implementOperationDomain(diaryContract, {
  week: (context, input) => diaryWeek(context, input),
  log: (context, input) =>
    withTransaction(context.db, async (tx) => {
      const result = await logDiaryFoodsTx(tx, input, context.actorContext);
      await recordChange(tx, { kind: "source", categories: ["meal"] });
      return result;
    }),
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
  move: (context, input) =>
    withTransaction(context.db, async (tx) => {
      const result = await moveDiaryEntryTx(tx, input, context.actorContext);
      await recordChange(tx, {
        kind: "source",
        categories: ["meal"],
      });
      return result;
    }),
  suggestions: (context, input) => diarySuggestions(context, input),
  foodHistory: (context, input) => diaryFoodHistory(context, input),
});
