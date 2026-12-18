import type { ActorContext } from "@cubby/schemas/context";
import {
  type DiaryLogInput,
  type DiaryLogRecipeInput,
  type DiaryLogRecipeOut,
  type DiaryMoveInput,
  type DiarySavePreparationInput,
  diaryMoveOut,
  type LogMealInput,
} from "@cubby/schemas/diary";
import {
  type MealId,
  type MealRecipeId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { MealType } from "@cubby/schemas/meal-classification";
import { type MealIntakeIntent, mealScale } from "@cubby/schemas/meal-shared";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { and, asc, eq } from "drizzle-orm";

import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import {
  insertMealFoodsTx,
  resolveUsdaSources,
} from "~/domains/meal/server/repo/food";
import { saveMealRecipePreparationTx } from "~/domains/meal/server/repo/portions";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import { createIntakeClock, resolveMealIntake } from "~/lib/meal-intake";
import { resolveRecipeServingValue } from "~/lib/recipe-servings";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

type TargetMeal = {
  id: MealId;
  shortcode: string;
  date: string;
  mealType: MealType | null;
  created: boolean;
};

const unavailable = () =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    "This diary entry is no longer available. Refresh the diary.",
  );

/**
 * The single meal in `date`/`mealType`, the named one, or a new one. The slot
 * lock serializes concurrent moves into an empty slot so they share one meal.
 */
type TargetMealInput = {
  date: string;
  mealType?: MealType | null;
  targetMealId?: DiaryMoveInput["targetMealId"];
};

export async function resolveTargetMeal(
  tx: DrizzleTransaction,
  actor: ActorContext,
  input: TargetMealInput,
  options?: { mealKind: "cooked" | "leftovers"; lockTarget: boolean },
): Promise<TargetMeal> {
  if (input.targetMealId) {
    const id = await resolveOrThrow(tx, "meal", input.targetMealId);
    const named = tx
      .select({
        id: meal.id,
        shortcode: meal.shortcode,
        date: meal.date,
        mealType: meal.mealType,
      })
      .from(meal)
      .where(and(eq(meal.id, id), notDeleted(meal)));
    const [row] =
      options?.lockTarget === false
        ? await named
        : await named.for("key share");
    if (!row) throw createAppError("MEAL_NOT_FOUND", "Meal not found");
    if (
      row.date !== input.date ||
      (input.mealType !== undefined && row.mealType !== input.mealType)
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Meal ${input.targetMealId} is not ${input.mealType ?? "unslotted"} on ${input.date}.`,
      );
    return { ...row, created: false };
  }
  if (!input.mealType)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose an existing meal or a meal slot.",
    );

  const candidates = tx
    .select({
      id: meal.id,
      shortcode: meal.shortcode,
      date: meal.date,
      mealType: meal.mealType,
    })
    .from(meal)
    .where(
      and(
        eq(meal.date, input.date),
        eq(meal.mealType, input.mealType),
        notDeleted(meal),
      ),
    )
    .orderBy(asc(meal.sortOrder), asc(meal.createdAt));
  const rows =
    options?.lockTarget === false
      ? await candidates
      : await candidates.for("key share");
  if (rows.length > 1)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${input.date} has ${rows.length} ${input.mealType} meals; choose a meal in the Diary.`,
    );
  if (rows[0]) return { ...rows[0], created: false };
  const fields = holdFieldsValues(
    "meal",
    {
      date: input.date,
      name: null,
      sortOrder: null,
      mealType: input.mealType,
      mealKind: options?.mealKind ?? "cooked",
    },
    "create",
  );
  const created = await insertWithShortcode(tx, "meal", fields.values);
  await fields.settle(tx, actor, created);
  await logAuditEntry(tx, actor, {
    entityKind: "meal",
    entityId: created.id,
    action: "create",
  });
  return {
    id: created.id,
    shortcode: created.shortcode,
    date: input.date,
    mealType: input.mealType,
    created: true,
  };
}

/**
 * The intent to store after a move. Explicit intents travel unchanged. A
 * legacy row (no stored intent) is pinned to what it means today, eaten or
 * planned, so the new date cannot silently reinterpret it.
 */
function intentToKeep(params: {
  stored: MealIntakeIntent | null;
  sourceDate: string;
  sourceMealType: MealType | null;
  confirmedAt?: Date | null;
  clock: ReturnType<typeof createIntakeClock>;
}): { intent: MealIntakeIntent; changed: boolean } {
  if (params.stored) return { intent: params.stored, changed: false };
  const resolved = resolveMealIntake({
    mealDate: params.sourceDate,
    mealType: params.sourceMealType,
    intakeIntent: null,
    confirmedAt: params.confirmedAt,
    asOf: params.clock.asOf,
    today: params.clock.today,
  });
  return {
    intent: resolved.state === "planned" ? "planned" : "logged",
    changed: true,
  };
}

/**
 * Move one direct food entry or recipe portion onto the meal in another
 * day/slot, keeping amount, eater, recipe occurrence, and intake intent.
 * Rejects ambiguous slots, no-op moves, and a portion that would duplicate
 * the same eater's portion from the same occurrence on the target meal.
 */
export async function moveDiaryEntryTx(
  tx: DrizzleTransaction,
  input: DiaryMoveInput,
  actor: ActorContext,
  asOf?: Date,
) {
  const clock = createIntakeClock(asOf);
  await lockSlot(tx, input);
  const sourceMealId = await resolveOrThrow(tx, "meal", input.entry.mealId);
  const [source] = await tx
    .select({ date: meal.date, mealType: meal.mealType })
    .from(meal)
    .where(and(eq(meal.id, sourceMealId), notDeleted(meal)))
    .for("key share");
  if (!source) throw createAppError("MEAL_NOT_FOUND", "Meal not found");

  const entry = input.entry;
  const locked =
    entry.entryKind === "food"
      ? await tx
          .select({
            ledgerPartyId: mealFoodEntry.ledgerPartyId,
            intakeIntent: mealFoodEntry.intakeIntent,
          })
          .from(mealFoodEntry)
          .where(
            and(
              eq(mealFoodEntry.id, entry.id),
              eq(mealFoodEntry.mealId, sourceMealId),
              notDeleted(mealFoodEntry),
            ),
          )
          .for("update")
          // Direct food entries never carried legacy confirmation.
          .then(([row]) => (row ? { ...row, confirmedAt: null } : undefined))
      : await (async () => {
          const eaterId = await resolveOrThrow(
            tx,
            "ledgerParty",
            entry.ledgerPartyId,
          );
          const [row] = await tx
            .select({
              ledgerPartyId: mealRecipePortion.ledgerPartyId,
              intakeIntent: mealRecipePortion.intakeIntent,
              confirmedAt: mealRecipePortion.confirmedAt,
            })
            .from(mealRecipePortion)
            .where(
              and(
                eq(mealRecipePortion.mealRecipeId, entry.mealRecipeId),
                eq(mealRecipePortion.mealId, sourceMealId),
                eq(mealRecipePortion.ledgerPartyId, eaterId),
                notDeleted(mealRecipePortion),
              ),
            )
            .for("update");
          return row;
        })();
  if (!locked) throw unavailable();

  const target = await resolveTargetMeal(tx, actor, input);
  if (target.id === sourceMealId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This entry is already on that meal.",
    );

  const keep = intentToKeep({
    stored: locked.intakeIntent ?? null,
    sourceDate: source.date,
    sourceMealType: source.mealType,
    confirmedAt: locked.confirmedAt,
    clock,
  });
  const intentUpdate = keep.changed
    ? { intakeIntent: keep.intent, intakeUpdatedAt: clock.asOf }
    : {};

  let movedId: string | null = null;
  if (entry.entryKind === "food") {
    const [moved] = await tx
      .update(mealFoodEntry)
      .set({ mealId: target.id, ...intentUpdate })
      .where(
        and(
          eq(mealFoodEntry.id, entry.id),
          eq(mealFoodEntry.mealId, sourceMealId),
          notDeleted(mealFoodEntry),
        ),
      )
      .returning({ id: mealFoodEntry.id });
    if (!moved) throw unavailable();
    movedId = moved.id;
  } else {
    const [collision] = await tx
      .select({ id: mealRecipePortion.id })
      .from(mealRecipePortion)
      .where(
        and(
          eq(mealRecipePortion.mealRecipeId, entry.mealRecipeId),
          eq(mealRecipePortion.mealId, target.id),
          eq(mealRecipePortion.ledgerPartyId, locked.ledgerPartyId),
          notDeleted(mealRecipePortion),
        ),
      )
      .limit(1);
    if (collision)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "That meal already has this person's portion of the same dish. Edit that portion instead.",
      );
    const [moved] = await tx
      .update(mealRecipePortion)
      .set({ mealId: target.id, ...intentUpdate })
      .where(
        and(
          eq(mealRecipePortion.mealRecipeId, entry.mealRecipeId),
          eq(mealRecipePortion.mealId, sourceMealId),
          eq(mealRecipePortion.ledgerPartyId, locked.ledgerPartyId),
          notDeleted(mealRecipePortion),
        ),
      )
      .returning({ id: mealRecipePortion.id });
    if (!moved) throw unavailable();
  }

  const [eater] = await tx
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(eq(ledgerParty.id, locked.ledgerPartyId))
    .limit(1);
  if (!eater) throw unavailable();

  for (const mealId of [sourceMealId, target.id])
    await logAuditEntry(tx, actor, {
      entityKind: "meal",
      entityId: mealId,
      action: "update",
    });

  const resolved = resolveMealIntake({
    mealDate: target.date,
    mealType: target.mealType,
    intakeIntent: keep.intent,
    asOf: clock.asOf,
    today: clock.today,
  });
  return diaryMoveOut.parse({
    entryKind: entry.entryKind,
    id: movedId,
    mealRecipeId:
      entry.entryKind === "recipePortion" ? entry.mealRecipeId : null,
    ledgerPartyId: parseShortcodeFor("ledgerParty", eater.shortcode),
    fromMealId: entry.mealId,
    toMealId: parseShortcodeFor("meal", target.shortcode),
    date: target.date,
    mealType: input.mealType,
    createdMeal: target.created,
    intakeIntent: keep.intent,
    intakeState: resolved.state,
    intakeSource: resolved.source,
    nextTransitionAt: resolved.nextTransitionAt,
  });
}

/** Resolve the destination and save all servings in the same transaction as the Meal. */
export async function logDiaryFoodsTx(
  tx: DrizzleTransaction,
  input: DiaryLogInput,
  actor: ActorContext,
  usdaClient?: UsdaFoodBatchPort,
  resolvedSources?: Map<number, FoodSummary>,
) {
  await lockSlot(tx, input);
  const target = await resolveTargetMeal(tx, actor, input);
  const saved = await insertMealFoodsTx(
    tx,
    target,
    input.entries.map((entry) => ({
      ...entry,
      intakeIntent: input.intakeIntent,
    })),
    actor,
    resolvedSources ?? (await resolveUsdaSources(input.entries, usdaClient)),
  );
  return {
    saved: saved.length,
    mealId: parseShortcodeFor("meal", target.shortcode),
  };
}

export async function saveDiaryPreparationTx(
  tx: DrizzleTransaction,
  { date, mealType, portions, ...preparation }: DiarySavePreparationInput,
  actor: ActorContext,
) {
  const changes = [];
  if (portions.length > 0) {
    const slot = { date, mealType };
    await lockSlot(tx, slot);
    // The preparation writer locks eaters before locking the meal rows.
    const target = await resolveTargetMeal(tx, actor, slot, {
      mealKind: "leftovers",
      lockTarget: false,
    });
    const mealId = parseShortcodeFor("meal", target.shortcode);
    for (const portion of portions) {
      changes.push({ ...portion, action: "set" as const, mealId });
    }
  }
  const saved = await saveMealRecipePreparationTx(
    tx,
    { ...preparation, changes },
    actor,
    "reject",
  );
  return saved.preparation;
}

/**
 * Batch scale for a number of cooked servings. `MealRecipe.scale` is a 4-byte
 * float, so the ratio is rounded up to the six digits that survive storage;
 * rounding down would leave a fully eaten batch looking over-allocated.
 */
function scaleForServings(servings: number, recipeServings: number): number {
  const exact = servings / recipeServings;
  const rounded = Number(exact.toPrecision(6));
  if (rounded >= exact) return rounded;
  const step = 10 ** (Math.floor(Math.log10(exact)) - 5);
  return Number((rounded + step).toPrecision(6));
}

/** One batch and its portions, without the slot they are eaten in. */
type PreparationToServe = LogMealInput["preparations"][number];

/** Write the batch a `newBatch` log cooks, at the meal it is eaten at. */
async function createBatch(
  tx: DrizzleTransaction,
  mealId: MealId,
  input: Extract<PreparationToServe, { mode: "newBatch" }>,
): Promise<MealRecipeId> {
  const recipeId = await resolveOrThrow(tx, "recipe", input.recipeId);
  const [source] = await tx
    .select({ servings: recipe.servings, yield: recipe.yield })
    .from(recipe)
    .where(and(eq(recipe.id, recipeId), notDeleted(recipe)))
    .for("key share");
  if (!source) throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
  let scale = 1;
  if (input.servings !== undefined) {
    const recipeServings = resolveRecipeServingValue(source);
    if (!recipeServings)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This recipe has no serving count to scale from. Add servings to the recipe, or log the batch without a serving count.",
      );
    const scaled = mealScale.safeParse(
      scaleForServings(input.servings, recipeServings),
    );
    if (!scaled.success)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${input.servings} servings is out of range for a recipe that makes ${recipeServings}.`,
      );
    scale = scaled.data;
  }
  const batch = await insertAndReturn(tx, mealRecipe, {
    mealId,
    recipeId,
    scale,
  });
  return batch.id;
}

/**
 * Serve portions at a resolved meal from an open batch or a new one. A person
 * who already ate from the batch at this meal gets the amount added on.
 */
export async function servePreparationTx(
  tx: DrizzleTransaction,
  target: TargetMeal,
  input: PreparationToServe,
  actor: ActorContext,
) {
  const mealId = parseShortcodeFor("meal", target.shortcode);
  const mealRecipeId =
    input.mode === "newBatch"
      ? await createBatch(tx, target.id, input)
      : input.mealRecipeId;
  const { preparation, portions } = await saveMealRecipePreparationTx(
    tx,
    {
      mealRecipeId,
      ...(input.mode === "newBatch"
        ? { actualYieldGrams: input.actualYieldGrams, cookNote: input.cookNote }
        : {}),
      changes: input.portions.map((portion) => ({
        ...portion,
        action: "set" as const,
        mealId,
      })),
    },
    actor,
    "serveMore",
  );
  return {
    mealRecipeId,
    createdBatch: input.mode === "newBatch",
    savedPortions: input.portions.map((portion, index) => ({
      ledgerPartyId: portion.ledgerPartyId,
      ...portions[index]!,
    })),
    preparation,
  };
}

/**
 * Eat a recipe in one diary slot, from an open batch or a new one. Meal,
 * batch, yield, and portions commit together or not at all.
 */
export async function logDiaryRecipeTx(
  tx: DrizzleTransaction,
  input: DiaryLogRecipeInput,
  actor: ActorContext,
): Promise<DiaryLogRecipeOut> {
  await lockSlot(tx, input);
  // Same order as the preparation writer: people, then meals, then the batch.
  await lockLedgerPartiesForReference(
    tx,
    input.portions.map((portion) => portion.ledgerPartyId),
  );
  const target = await resolveTargetMeal(tx, actor, input, {
    mealKind: input.mode === "newBatch" ? "cooked" : "leftovers",
    lockTarget: false,
  });
  return {
    mealId: parseShortcodeFor("meal", target.shortcode),
    createdMeal: target.created,
    ...(await servePreparationTx(tx, target, input, actor)),
  };
}

// Take the same lock as other Diary writes before any source row locks.
export async function lockSlot(tx: DrizzleTransaction, input: TargetMealInput) {
  if (!input.targetMealId) {
    if (!input.mealType)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Choose an existing meal or a meal slot.",
      );
    await advisoryXactLock(tx, "meal-slot", `${input.date}:${input.mealType}`);
  }
}
