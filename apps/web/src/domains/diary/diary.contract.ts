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
      native: {
        method: "saveDiaryPreparation",
        doc: "Serve new portions of an existing batch and edit its yield, note, or shared grams together. Use logDiaryRecipe to log eating.",
      },
      note: "Serve leftover portions in a diary slot and create the meal only if a serving needs it.",
      command: { label: "Save leftover portions", confirmation: null },
      input: schemas.diarySavePreparationInput,
      output: saveMealRecipePreparationOut,
      invalidates: ["meal"],
    }),
    logRecipe: mutation({
      native: {
        method: "logDiaryRecipe",
        doc: "Log one or more people eating a recipe in a meal slot, from an open batch or a new one. The meal, batch, and portions save together; a second helping adds to the first.",
      },
      note: "Interactive recipe logging from the diary. Agents add the recipe to a meal and save its portions through the meal tools.",
      command: { label: "Log recipe", confirmation: null },
      input: schemas.diaryLogRecipeInput,
      output: schemas.diaryLogRecipeOut,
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
        doc: "Personalized foods, recipes, and repeatable food combinations for one person's meal slot, with usual portions, stock, and open leftovers. Foods carry saveFoods drafts; recipes log through logDiaryRecipe.",
      },
      note: "Diary quick-add picker; agents search entities directly",
      input: schemas.diarySuggestionsInput,
      output: schemas.diarySuggestionsOut,
      cache: {
        tags: [["diary", "suggestions"], ...DIARY_TAGS, ["inventory"]],
      },
    }),
    recentFoods: query({
      native: {
        method: "diaryRecentFoods",
        doc: `Foods and recipes the household logged over the last ${schemas.RECENT_FOOD_WINDOW_DAYS} days, by recency and by frequency, with the latest portion of each. Includes foods already logged that day.`,
      },
      note: "Repeat list in the food logger; agents read daily_intake",
      input: schemas.diaryRecentFoodsInput,
      output: schemas.diaryRecentFoodsOut,
      cache: { tags: [["diary", "recentFoods"], ...DIARY_TAGS] },
    }),
    usualAmounts: query({
      native: {
        method: "diaryUsualAmounts",
        doc: "The amount each person usually eats of each food or recipe, for prefilling a portion per person in one call.",
      },
      note: "Prefills portions in the food picker; agents read foodHistory evidence through daily_intake",
      input: schemas.diaryUsualAmountsInput,
      output: schemas.diaryUsualAmountsOut,
      cache: { tags: [["diary", "usualAmounts"], ...DIARY_TAGS] },
    }),
    foodHistory: query({
      native: {
        method: "diaryFoodHistory",
        doc: "Per-person history for a product, ingredient, or recipe: dates, amounts, typical portion, and frequency, plus the recipes that use it.",
      },
      note: "Food detail history panel; agents read entity timelines and daily_intake",
      input: schemas.diaryFoodHistoryInput,
      output: schemas.diaryFoodHistoryOut,
      cache: { tags: [["diary", "foodHistory"], ...DIARY_TAGS] },
    }),
    foodEditImpact: query({
      native: {
        method: "diaryFoodEditImpact",
        doc: "Who already ate a food, when, and which recipes use it, so a nutrition edit can show what it restates. Accepted coaching targets never change.",
      },
      note: "Shown beside a nutrition edit before saving; agents read daily_intake",
      input: schemas.diaryFoodEditImpactInput,
      output: schemas.diaryFoodEditImpactOut,
      cache: { tags: [["diary", "foodEditImpact"], ...DIARY_TAGS] },
    }),
  },
  { exposure: "view" },
);
