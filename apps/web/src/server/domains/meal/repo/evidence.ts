import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import type {
  MealEntryEvidenceInput,
  MealEntryEvidenceOut,
  StoredMealEntryEvidence,
} from "@cubby/schemas/meal-fields";
import type { MealFoodAmount } from "@cubby/schemas/meal-shared";

import type { mealFoodEntry } from "~/server/db/schema";

type FoodEntryRow = typeof mealFoodEntry.$inferSelect;
type EvidenceRow = Pick<
  FoodEntryRow,
  | "sourceKind"
  | "name"
  | "nutrients"
  | "amountValue"
  | "amountUnit"
  | "evidence"
>;

/** Drop absent keys, and the whole value when nothing is left to record. */
const compactEvidence = (
  evidence: StoredMealEntryEvidence,
): StoredMealEntryEvidence | null => {
  const entries = Object.entries(evidence).filter(
    ([, value]) => value !== undefined,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : null;
};

/** Stored evidence as reads return it: the USDA snapshot becomes its identity. */
export const publicEvidence = (
  evidence: StoredMealEntryEvidence | null,
): MealEntryEvidenceOut | null => {
  if (!evidence) return null;
  const { usda, ...facts } = evidence;
  return usda ? { ...facts, usda: usda.food } : facts;
};

/**
 * Evidence for another occasion of the same food. The eaten time never
 * carries over, and facts about the portion stay only with the same amount.
 */
export const repeatedEvidence = (
  evidence: StoredMealEntryEvidence | null,
  sameAmount = true,
): StoredMealEntryEvidence | null => {
  if (!evidence) return null;
  const {
    localTime: _localTime,
    serving,
    grams,
    nutrients,
    ...food
  } = evidence;
  return compactEvidence(
    sameAmount ? { ...food, serving, grams, nutrients } : food,
  );
};

/** Repeated evidence as a draft a client sends back. */
export const draftEvidence = (
  evidence: StoredMealEntryEvidence | null,
  sameAmount: boolean,
): MealEntryEvidenceInput | null => {
  const repeated = repeatedEvidence(evidence, sameAmount);
  if (!repeated) return null;
  const { usda, ...facts } = repeated;
  return usda ? { ...facts, fdcId: usda.food.fdcId } : facts;
};

/**
 * Evidence once an entry stops describing its food with its own values. A
 * manual row's name, nutrients and USDA snapshot move here before the columns
 * clear. Facts already recorded are the original and win.
 */
export const evidenceAfterSourceChange = (
  row: EvidenceRow,
  nextAmount: MealFoodAmount | null,
): StoredMealEntryEvidence | null => {
  const recorded = row.evidence ?? {};
  const amount = optionalAmountFromColumns(row);
  const amountChanged =
    amount?.value !== nextAmount?.value || amount?.unit !== nextAmount?.unit;
  const { usda, ...nutrients } = row.nutrients ?? {};
  const original: StoredMealEntryEvidence =
    row.sourceKind === "manual"
      ? {
          name: row.name ?? undefined,
          serving: amount ?? undefined,
          nutrients: Object.keys(nutrients).length > 0 ? nutrients : undefined,
          usda,
        }
      : { serving: (amountChanged && amount) || undefined };
  return compactEvidence({ ...original, ...recorded });
};
