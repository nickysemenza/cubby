import {
  MEAL_TYPE_START_MINUTES,
  type MealType,
} from "@cubby/schemas/meal-classification";
import type {
  MealIntakeIntent,
  MealIntakeSource,
  MealIntakeState,
} from "@cubby/schemas/meal-shared";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";

/**
 * Default canonical start time (minutes past household midnight) for an
 * unslotted meal (`mealType === null`): 19:00 (dinner), matching the most
 * common household meal slot.
 */
const DEFAULT_UNSLOTTED_MEAL_START_MINUTES = MEAL_TYPE_START_MINUTES.dinner;

export type IntakeClock = {
  asOf: Date;
  today: string;
};

export type MealIntakeResolutionInput = {
  mealDate: string;
  mealType: MealType | null | undefined;
  intakeIntent: MealIntakeIntent | null | undefined;
  /** Legacy confirmation timestamp on MealRecipePortion (ignored once `intakeIntent` is set). */
  confirmedAt?: Date | null | undefined;
  asOf: Date;
  /** Precomputed `householdLocalDate(asOf)` when resolving many rows under one clock. */
  today?: string;
};

export type ResolvedMealIntake = {
  /** Effective intake state at `asOf`. */
  state: MealIntakeState;
  /** Stored explicit intent, or `null` for legacy pre-intent rows. */
  intent: MealIntakeIntent | null;
  /** Provenance of `state`: explicit intent, elapsed plan, legacy confirmation, or legacy inference. */
  source: MealIntakeSource;
  /** True when this entry counts in actual consumed totals (`person.totals`). */
  countsAsActual: boolean;
  /** True when this entry counts in projected totals (`person.projectedTotals`). */
  countsAsProjected: boolean;
  /** Canonical household mealtime instant for the target meal. */
  mealTime: Date;
  /** Next instant when a planned entry will transition to `assumed_eaten`, or `null`. */
  nextTransitionAt: Date | null;
};

/** Capture one `asOf` instant and its household calendar date for an entire read. */
export function createIntakeClock(asOf: Date = new Date()): IntakeClock {
  const instant = new Date(asOf.getTime());
  return {
    asOf: instant,
    today: householdLocalDate(instant),
  };
}

/** Canonical minutes past household midnight for a meal's eating occasion. */
function mealStartMinutes(mealType: MealType | null | undefined): number {
  return mealType
    ? MEAL_TYPE_START_MINUTES[mealType]
    : DEFAULT_UNSLOTTED_MEAL_START_MINUTES;
}

/** Resolve a meal's canonical eating instant in the household timezone. */
export function mealTargetTime(
  mealDate: string,
  mealType: MealType | null | undefined,
): Date {
  return householdDateTime(mealDate, mealStartMinutes(mealType));
}

export function countsAsActualIntake(state: MealIntakeState): boolean {
  return state === "logged" || state === "assumed_eaten";
}

export function countsAsProjectedIntake(state: MealIntakeState): boolean {
  return state !== "skipped";
}

/**
 * Single unified intake state resolver for both direct food entries
 * (`MealFoodEntry`) and recipe portions (`MealRecipePortion`).
 */
export function resolveMealIntake(
  params: MealIntakeResolutionInput,
): ResolvedMealIntake {
  const today = params.today ?? householdLocalDate(params.asOf);
  const mealTime = mealTargetTime(params.mealDate, params.mealType);
  const intent = params.intakeIntent ?? null;

  if (intent === "logged") {
    return {
      state: "logged",
      intent: "logged",
      source: "explicit",
      countsAsActual: true,
      countsAsProjected: true,
      mealTime,
      nextTransitionAt: null,
    };
  }

  if (intent === "skipped") {
    return {
      state: "skipped",
      intent: "skipped",
      source: "explicit",
      countsAsActual: false,
      countsAsProjected: false,
      mealTime,
      nextTransitionAt: null,
    };
  }

  if (intent === "planned") {
    const elapsed = params.asOf.getTime() >= mealTime.getTime();
    return elapsed
      ? {
          state: "assumed_eaten",
          intent: "planned",
          source: "planned_elapsed",
          countsAsActual: true,
          countsAsProjected: true,
          mealTime,
          nextTransitionAt: null,
        }
      : {
          state: "planned",
          intent: "planned",
          source: "explicit",
          countsAsActual: false,
          countsAsProjected: true,
          mealTime,
          nextTransitionAt: mealTime,
        };
  }

  // Legacy row (`intent === null`): preserve existing confirmed portions on
  // today/past dates, treat future rows as planned even if an older UI wrote
  // `confirmedAt`, and infer elapsed rows from target mealtime.
  if (params.confirmedAt != null && params.mealDate <= today) {
    return {
      state: "logged",
      intent: null,
      source: "legacy_confirmed",
      countsAsActual: true,
      countsAsProjected: true,
      mealTime,
      nextTransitionAt: null,
    };
  }

  const elapsed = params.asOf.getTime() >= mealTime.getTime();
  return elapsed
    ? {
        state: "assumed_eaten",
        intent: null,
        source: "legacy_inferred",
        countsAsActual: true,
        countsAsProjected: true,
        mealTime,
        nextTransitionAt: null,
      }
    : {
        state: "planned",
        intent: null,
        source: "legacy_inferred",
        countsAsActual: false,
        countsAsProjected: true,
        mealTime,
        nextTransitionAt: mealTime,
      };
}

/** Return the earliest upcoming transition instant, or `null` if none remain. */
export function earliestTransition(
  dates: Iterable<Date | null | undefined>,
): Date | null {
  let earliest: Date | null = null;
  for (const candidate of dates) {
    if (!candidate) continue;
    if (!earliest || candidate.getTime() < earliest.getTime()) {
      earliest = candidate;
    }
  }
  return earliest;
}

/**
 * Default explicit `intakeIntent` when creating a new entry without specifying
 * one: today and past meals count immediately (`"logged"`), while future meals
 * start as `"planned"`.
 */
export function defaultIntakeIntentForDate(
  mealDate: string,
  asOf: Date = new Date(),
  today: string = householdLocalDate(asOf),
): MealIntakeIntent {
  return mealDate > today ? "planned" : "logged";
}

/**
 * Resolve the stored `intakeIntent` to write during a recipe portion save,
 * unifying explicit `intakeIntent` with legacy `confirmed` callers.
 */
export function resolvePortionWriteIntent(params: {
  explicitIntent?: MealIntakeIntent | undefined;
  legacyConfirmed?: boolean | undefined;
  priorIntent?: MealIntakeIntent | null | undefined;
  mealDate: string;
  asOf: Date;
  today?: string;
}): MealIntakeIntent | null {
  if (params.explicitIntent !== undefined) return params.explicitIntent;
  const today = params.today ?? householdLocalDate(params.asOf);
  if (params.legacyConfirmed !== undefined) {
    if (!params.legacyConfirmed) return "planned";
    return params.mealDate > today ? "planned" : "logged";
  }
  if (params.priorIntent !== undefined) return params.priorIntent;
  return defaultIntakeIntentForDate(params.mealDate, params.asOf, today);
}
