import * as schemas from "@cubby/schemas/diary";
import { saveMealRecipePreparationOut } from "@cubby/schemas/meal";

import { defineContract, mutation, query } from "~/contracts/define";

/** Diary reads derive from Meals, recipe totals, and Products; any of them may move the numbers. */
const DIARY_TAGS = [
  ["meal"],
  ["product"],
  ["ingredient"],
  ["recipe"],
  ["ledgerParty"],
] as const;

/**
 * One person's food diary over household Meals: a week overview, moving an
 * entry between days and meal slots, personalized repeat suggestions, and
 * per-person history for a food. All direct entries use the Meal food writer.
 */
export const diaryContract = defineContract(
  "diary",
  {
    week: query({
      native: {
        method: "diaryWeek",
        doc: "Seven days of one person's diary: eaten/projected macros, entry counts, day status, stored completeness reviews, and active targets.",
      },
      note: "Diary week strip for web and iPhone; agents read nutrition_read.daily_intake per day",
      input: schemas.diaryWeekInput,
      output: schemas.diaryWeekOut,
      cache: { tags: [["diary", "week"], ...DIARY_TAGS] },
    }),
    log: mutation({
      native: {
        method: "logDiaryFoods",
        doc: "Log reviewed food servings together in a meal slot, creating the meal if needed.",
      },
      note: "Interactive food logging for the chosen meal slot. Agents use nutrition.save_food on a specific meal.",
      command: { label: "Log foods", confirmation: null },
      input: schemas.diaryLogInput,
      output: schemas.diaryLogOut,
      invalidates: ["meal"],
    }),
    savePreparation: mutation({
      note: "Serve leftover portions in a diary slot and create the meal only if a serving needs it.",
      command: { label: "Save leftover portions", confirmation: null },
      input: schemas.diarySavePreparationInput,
      output: saveMealRecipePreparationOut,
      invalidates: ["meal"],
    }),
    move: mutation({
      native: {
        method: "moveDiaryEntry",
        doc: "Move one direct food entry or recipe portion to another day and meal slot, keeping its amount and intake intent.",
      },
      note: "Interactive diary drag/move; agents remove and re-save foods through nutrition.save_food",
      command: { label: "Move entry", confirmation: null },
      input: schemas.diaryMoveInput,
      output: schemas.diaryMoveOut,
      invalidates: ["meal"],
    }),
    suggestions: query({
      native: {
        method: "diarySuggestions",
        doc: "Personalized foods and repeatable food combinations for one person's meal slot, with usual portions and stock signals; each carries saveFoods drafts.",
      },
      note: "Diary quick-add picker; agents search entities directly",
      input: schemas.diarySuggestionsInput,
      output: schemas.diarySuggestionsOut,
      cache: {
        tags: [["diary", "suggestions"], ...DIARY_TAGS, ["inventory"]],
      },
    }),
    foodHistory: query({
      native: {
        method: "diaryFoodHistory",
        doc: "Per-person history for a product, ingredient, or recipe: dates, amounts, typical portion, and frequency.",
      },
      note: "Food detail history panel; agents read entity timelines and daily_intake",
      input: schemas.diaryFoodHistoryInput,
      output: schemas.diaryFoodHistoryOut,
      cache: { tags: [["diary", "foodHistory"], ...DIARY_TAGS] },
    }),
  },
  { exposure: "view" },
);
