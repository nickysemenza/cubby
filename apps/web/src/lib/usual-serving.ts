import type { MealType } from "@cubby/schemas/meal-classification";
import type {
  MealFoodAmount,
  MealIntakeState,
} from "@cubby/schemas/meal-shared";

import { countsAsActualIntake } from "~/lib/meal-intake";

/** One past entry of a single food or recipe by a single person. */
export interface ServingObservation {
  amount: MealFoodAmount | null;
  intakeState: MealIntakeState;
  mealType: MealType | null;
  /** Household date the entry was eaten on. */
  date: string;
  createdAt: Date;
}

const isNewer = (a: ServingObservation, b: ServingObservation) =>
  a.date === b.date ? a.createdAt > b.createdAt : a.date > b.date;

export function lastConfirmedAmount(rows: readonly ServingObservation[]) {
  let latest: ServingObservation | undefined;
  for (const row of rows)
    if (
      row.intakeState === "logged" &&
      row.amount &&
      (!latest || isNewer(row, latest))
    )
      latest = row;
  return latest?.amount ?? undefined;
}

/** The most frequent exact `(unit, value)`; ties go to the most recent entry. */
function modalAmount(
  observations: readonly ServingObservation[],
): MealFoodAmount | null {
  const tally = new Map<
    string,
    { amount: MealFoodAmount; count: number; latest: ServingObservation }
  >();
  for (const observation of observations) {
    const { amount } = observation;
    if (!amount) continue;
    const key = `${amount.unit.trim().toLowerCase()}|${amount.value}`;
    const seen = tally.get(key);
    if (!seen) tally.set(key, { amount, count: 1, latest: observation });
    else {
      seen.count += 1;
      if (isNewer(observation, seen.latest)) {
        seen.latest = observation;
        seen.amount = amount;
      }
    }
  }
  let best: {
    amount: MealFoodAmount;
    count: number;
    latest: ServingObservation;
  } | null = null;
  for (const candidate of tally.values())
    if (
      !best ||
      candidate.count > best.count ||
      (candidate.count === best.count && isNewer(candidate.latest, best.latest))
    )
      best = candidate;
  return best?.amount ?? null;
}

/**
 * The amount one person usually eats of one food, learned from what they ate.
 * Planned and skipped entries never teach an amount. With `mealType`, that
 * slot's entries decide when any exist; otherwise every slot does. Null when
 * nothing was eaten with an amount, so callers fall back to their own default
 * instead of presenting a guess as a habit.
 */
export function learnUsualServing(
  observations: readonly ServingObservation[],
  mealType?: MealType | null,
): MealFoodAmount | null {
  const eaten = observations.filter((entry) =>
    countsAsActualIntake(entry.intakeState),
  );
  const inSlot = mealType
    ? modalAmount(eaten.filter((entry) => entry.mealType === mealType))
    : null;
  return inSlot ?? modalAmount(eaten);
}
