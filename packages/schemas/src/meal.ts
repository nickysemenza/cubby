import { mealFilterFields as mealBaseFilterFields } from "./generated/entity-contracts.meal.gen";
import { mealFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.meal.gen";
import { rawUpcomingMealSummary } from "./meal-raw-read";
import { z } from "zod";

const mealListItemOut = mealFieldEnvelopeSchemas.list;

export * from "./meal-nutrition";
export * from "./meal-amount";
import { mealFoodAmount } from "./meal-amount";
import {
  recipeDecisions,
  recipeYieldSchema,
  recipeRefOut,
  servingYieldWarning,
  subRecipeDecisionMode,
} from "./recipe-shared";
import { uniqueBy } from "./base-entity";
import {
  aggregatedNeedOut,
  contributionAllocation,
  decisionNodeOptionOut,
  decisionSourceSchema,
  needViaOut,
  stockRangeOut,
  subRecipeBlockReason,
} from "./availability";
import { amount, dateTime } from "./codec";
import { money } from "./money";
import {
  ledgerPartyShortcode,
  mealRecipeId,
  mealShortcode,
  recipeShortcode,
  sha256HexSchema,
} from "./identifiers";
import { ledgerPartyPersonSummary } from "./ledger-party-fields";
import { mealKindSchema } from "./meal-classification";
import {
  mealDate,
  mealIntakeIntent,
  mealIntakeSource,
  mealIntakeState,
  mealScale,
  mealYieldGrams,
} from "./meal-shared";
import {
  nutritionTotals,
  nutritionTotalsPartial,
  measureEstimate,
} from "./nutrition";
export {
  type MealRecipeInput,
  type MealRecipeYieldContainer,
  type MealRecipeYieldDetails,
} from "./meal-fields";
import { mealRecipeYieldDetails } from "./meal-fields";
export { mealDateRange } from "./meal-shared";

export const mealAddRecipeInput = z.object({
  mealId: mealShortcode,
  recipeId: recipeShortcode.describe("Recipe ID to plan into the meal"),
  scale: mealScale.default(1).describe("Scale multiplier (1 = as written)"),
  convertToCooked: z
    .boolean()
    .optional()
    .describe(
      "Explicitly reviewed conversion to cooked, committed with the recipe addition",
    ),
  sortOrder: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe("Sort order within the meal"),
  estimatedYieldGrams: mealYieldGrams
    .nullable()
    .optional()
    .describe(
      "Estimated total cooked yield in grams for this planned occurrence (used for per-gram portions until actualYieldGrams is measured)",
    ),
  decisions: recipeDecisions
    .optional()
    .describe("Per-line cook/plan decisions keyed by transitive line path"),
});

// mealRecipe.id is a declared exception to shortcode-only ids: the meal-recipe
// join row has no shortcode, so agents address it by this raw id.
const mealRecipeOccurrenceId = mealRecipeId.describe(
  "Meal-recipe ID (the `id` inside a meal's recipes[], NOT the recipe id)",
);

export const mealUpdateRecipeInput = z.object({
  expectedBatch: z
    .object({ scale: mealScale, decisions: recipeDecisions })
    .optional()
    .describe(
      "Choices and scale shown before editing. Reject a stale batch preview.",
    ),
  id: mealRecipeOccurrenceId,
  scale: mealScale.optional().describe("New scale multiplier (e.g. 1.5)"),
  sortOrder: z.number().int().nullable().optional().describe("New sort order"),
  decisions: recipeDecisions
    .optional()
    .describe("Per-line cook/plan decisions keyed by transitive line path"),
  cookNote: z
    .string()
    .trim()
    .max(2000)
    .nullable()
    .optional()
    .describe("Plain cook note for this occurrence (pass null to clear)"),
});

export const mealRecipeIdInput = z.object({
  id: mealRecipeOccurrenceId,
});

export const mealFilterFields = {
  ...mealBaseFilterFields,
  recipeCostCoverage: z
    .boolean()
    .optional()
    .describe(
      "Meals with a live recipe whose priced ingredients are incomplete.",
    ),
  from: mealDate.optional().describe("Only meals on or after this day"),
  to: mealDate.optional().describe("Only meals on or before this day"),
};

const mealFiltersSchema = z.object(mealFilterFields);
export type MealFilters = z.infer<typeof mealFiltersSchema>;

const mealPreparationYieldBasis = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.enum(["actual", "estimated", "recipe"]),
      lowerGrams: z.number().positive(),
      upperGrams: z.number().positive().nullable(),
    }),
    z.object({
      kind: z.literal("missing"),
      lowerGrams: z.null(),
      upperGrams: z.null(),
    }),
  ])
  .meta({ id: "MealPreparationYieldBasis" });
export type MealPreparationYieldBasis = z.infer<
  typeof mealPreparationYieldBasis
>;

const mealRecipePreparationSetChange = z.object({
  action: z.literal("set"),
  mealId: mealShortcode,
  ledgerPartyId: ledgerPartyShortcode,
  amount: mealFoodAmount,
  intakeIntent: mealIntakeIntent.optional(),
  confirmed: z.boolean().optional(),
});

const mealRecipePreparationRemoveChange = z.object({
  action: z.literal("remove"),
  mealId: mealShortcode,
  ledgerPartyId: ledgerPartyShortcode,
});

const mealRecipePreparationChange = z
  .discriminatedUnion("action", [
    mealRecipePreparationSetChange,
    mealRecipePreparationRemoveChange,
  ])
  .meta({ id: "MealRecipePreparationChange" });
export type MealRecipePreparationChange = z.infer<
  typeof mealRecipePreparationChange
>;

export const getMealPreparationsInput = z.object({
  mealId: mealShortcode,
});
export type GetMealPreparationsInput = z.infer<typeof getMealPreparationsInput>;

export const saveMealRecipePreparationInput = z.object({
  mealRecipeId,
  expectedRevision: sha256HexSchema.optional(),
  estimatedYieldGrams: mealYieldGrams.nullable().optional(),
  actualYieldGrams: mealYieldGrams.nullable().optional(),
  yieldDetails: mealRecipeYieldDetails
    .nullable()
    .optional()
    .describe(
      "Optional container gross-minus-tare breakdown (when set, its net sum populates actualYieldGrams; pass null to clear)",
    ),
  cookNote: z
    .string()
    .trim()
    .max(2000)
    .nullable()
    .optional()
    .describe("Plain cook note for this preparation (pass null to clear)"),
  sharedGrams: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Grams served to guests or shared outside personal portions (leaves personal intake unchanged)",
    ),
  closed: z
    .boolean()
    .optional()
    .describe(
      "Mark this preparation finished/closed so it drops out of Add leftovers (pass false to reopen)",
    ),
  changes: z
    .array(mealRecipePreparationChange)
    .refine(
      ...uniqueBy(
        (change: MealRecipePreparationChange) =>
          `${change.mealId}:${change.ledgerPartyId}`,
        "changes must not repeat a target meal and ledger party",
      ),
    ),
});
export type SaveMealRecipePreparationInput = z.infer<
  typeof saveMealRecipePreparationInput
>;

const mealPreparationSourceMealOut = z.object({
  id: mealShortcode,
  date: mealDate,
  displayName: z.string(),
});

const mealRecipePreparationPortionOut = z.object({
  targetMeal: mealPreparationSourceMealOut,
  eater: ledgerPartyPersonSummary,
  amount: mealFoodAmount,
  grams: z.number().positive().nullable(),
  weight: measureEstimate,
  batchShare: measureEstimate,
  confirmedAt: dateTime.nullable(),
  intakeIntent: mealIntakeIntent.nullable().default(null),
  intakeState: mealIntakeState.default("planned"),
  intakeSource: mealIntakeSource.default("legacy_inferred"),
  nextTransitionAt: dateTime.nullable().default(null),
  servedHere: z.boolean(),
  totals: nutritionTotals,
});
export type MealRecipePreparationPortionOut = z.infer<
  typeof mealRecipePreparationPortionOut
>;

const mealRecipePreparationSourceSummaryOut = z.object({
  assignedGrams: z.number().nonnegative().nullable(),
  consumedGrams: z.number().nonnegative().nullable().optional(),
  confirmedGrams: z.number().nonnegative().nullable(),
  sharedGrams: z.number().int().nonnegative().default(0),
  assignedShare: measureEstimate,
  // Negative is meaningful: it exposes an over-assigned preparation.
  unassignedGrams: z.number().nullable(),
  // Physical food left on hand: produced yield minus consumed (date <= today) portions and sharedGrams.
  physicalRemainingGrams: z.number().nullable().optional(),
});

const preparedHereMatchesSourceSummary = [
  (preparation: { preparedHere: boolean; sourceSummary: unknown }) =>
    preparation.preparedHere === (preparation.sourceSummary !== null),
  "sourceSummary is available exactly when the preparation was prepared here",
] as const;

const mealRecipePreparationFields = {
  mealRecipeId,
  revision: sha256HexSchema.optional(),
  preparedHere: z.boolean(),
  sourceMeal: mealPreparationSourceMealOut,
  recipe: recipeRefOut,
  scale: mealScale,
  recipeServings: z.number().positive().nullable(),
  recipeServingsUpper: z.number().positive().optional(),
  recipeYield: recipeYieldSchema.nullable(),
  estimatedYieldGrams: mealYieldGrams.nullable(),
  actualYieldGrams: mealYieldGrams.nullable(),
  yieldDetails: mealRecipeYieldDetails.nullable().optional(),
  cookNote: z.string().nullable().optional(),
  sharedGrams: z.number().int().nonnegative().default(0),
  closedAt: dateTime.nullable().optional(),
  decisions: recipeDecisions.optional(),
  yieldBasis: mealPreparationYieldBasis,
  totals: nutritionTotals,
  sourceSummary: mealRecipePreparationSourceSummaryOut.nullable(),
  warnings: z.array(servingYieldWarning).optional(),
  portions: z.array(mealRecipePreparationPortionOut),
};

const mealRecipePreparationOut = z
  .object(mealRecipePreparationFields)
  .refine(...preparedHereMatchesSourceSummary);
export type MealRecipePreparationOut = z.infer<typeof mealRecipePreparationOut>;

const mealPreparationTotalsPartOut = z.object({
  portionCount: z.number().int().nonnegative(),
  totals: nutritionTotals,
});

export const getMealPreparationsOut = z.object({
  mealId: mealShortcode,
  asOf: dateTime.optional(),
  nextTransitionAt: dateTime.nullable().optional(),
  preparations: z.array(mealRecipePreparationOut),
  totals: z.object({
    confirmed: mealPreparationTotalsPartOut,
    projected: mealPreparationTotalsPartOut,
  }),
});
export type GetMealPreparationsOut = z.infer<typeof getMealPreparationsOut>;

const mealPreparationNutritionDetail = z.enum([
  "full",
  "macros",
  "kcal",
  "none",
]);
export type MealPreparationNutritionDetail = z.infer<
  typeof mealPreparationNutritionDetail
>;

export const getMealPreparationsMcpInput = getMealPreparationsInput.extend({
  nutrition: mealPreparationNutritionDetail.default("full"),
});

/**
 * `nutrition_read.preparations_detail` over MCP: the same shape as {@link getMealPreparationsOut}
 * but every `totals.nutrition` may be a subset of the 22 nutrient keys. One
 * meal read carries (1 + preparations + portions + 2) totals objects; at 22
 * estimates each that was ~10KB to answer "is this portion confirmed?". The
 * HTTP route and the web UI keep the exhaustive shape.
 */
export const getMealPreparationsMcpOut = z.object({
  mealId: mealShortcode,
  asOf: dateTime.optional(),
  nextTransitionAt: dateTime.nullable().optional(),
  preparations: z.array(
    z
      .object({
        ...mealRecipePreparationFields,
        totals: nutritionTotalsPartial,
        portions: z.array(
          mealRecipePreparationPortionOut.extend({
            totals: nutritionTotalsPartial,
          }),
        ),
      })
      .refine(...preparedHereMatchesSourceSummary),
  ),
  totals: z.object({
    confirmed: mealPreparationTotalsPartOut.extend({
      totals: nutritionTotalsPartial,
    }),
    projected: mealPreparationTotalsPartOut.extend({
      totals: nutritionTotalsPartial,
    }),
  }),
});

export const saveMealRecipePreparationOut = z.object({
  mealRecipeId,
  estimatedYieldGrams: mealYieldGrams.nullable(),
  actualYieldGrams: mealYieldGrams.nullable(),
  yieldDetails: mealRecipeYieldDetails.nullable().optional(),
  cookNote: z.string().nullable().optional(),
  sharedGrams: z.number().int().nonnegative().default(0),
  closedAt: dateTime.nullable().optional(),
  affectedMealIds: z.array(mealShortcode),
});
export type SaveMealRecipePreparationOut = z.infer<
  typeof saveMealRecipePreparationOut
>;

/** Generic MCP entity result; MealRecipe rows have no public shortcode. */

export const mealRecipeOut = mealListItemOut.shape.recipes.element;
if (mealRecipeOut instanceof z.ZodObject) {
  const mealRecipeSummary = mealRecipeOut.shape.recipe;
  if (mealRecipeSummary instanceof z.ZodType) {
    z.globalRegistry.add(mealRecipeSummary, {
      ...z.globalRegistry.get(mealRecipeSummary),
      id: "MealRecipeSummary",
    });
  }
}
export type MealRecipeOut = z.output<typeof mealRecipeOut>;
export const mealFoodEntryOut = mealListItemOut.shape.foodEntries.element;

export const upcomingMealSummaryOut = rawUpcomingMealSummary
  .omit({ mealType: true, mealKind: true })
  .extend({
    fields: mealFieldEnvelopeSchemas.output.shape.fields.pick({
      mealType: true,
      mealKind: true,
    }),
  })
  .array();

export const shoppingListContribution = z.object({
  mealId: mealShortcode,
  mealName: z.string(),
  date: mealDate,
  mealRecipeId,
  recipeId: recipeShortcode,
  recipeName: z.string(),
  scale: mealScale,
  needValue: z.number().nullable(),
  needUpperValue: z.number().nullable().optional(),
  amount: amount.nullable(),
  lineIndex: z.number().int().nonnegative(),
  linePath: z.string().optional(),
  via: z.array(needViaOut),
  ...contributionAllocation,
});
export type ShoppingListContribution = z.infer<typeof shoppingListContribution>;

export const shoppingListDecisionNode = z.object({
  mealId: mealShortcode,
  mealName: z.string(),
  date: mealDate,
  mealRecipeId,
  recipeId: recipeShortcode,
  recipeName: z.string(),
  scale: mealScale.optional(),
  linePath: z.string(),
  lineId: z.string(),
  via: z.array(needViaOut),
  name: z.string(),
  optional: z.boolean(),
  excluded: z.boolean(),
  subRecipeId: recipeShortcode.nullable(),
  subRecipeMode: subRecipeDecisionMode,
  activeOptionIndex: z.number().int().nonnegative().nullable(),
  decisionSource: decisionSourceSchema,
  options: z.array(decisionNodeOptionOut),
  currentDecisions: recipeDecisions,
});
export type ShoppingListDecisionNode = z.infer<typeof shoppingListDecisionNode>;

/**
 * A sub-recipe whose ingredients are NOT in `items`. Server-enforced disclosure
 * of a real omission — deliberately its own channel rather than a pseudo-item,
 * which would sort to the bottom of a shortfall-ordered list and read as "fine".
 */
const unexpandedSubRecipeOut = z.object({
  recipeId: recipeShortcode,
  name: z.string(),
  reason: subRecipeBlockReason,
  amount: amount.nullable(),
  via: z.array(needViaOut),
  mealId: mealShortcode,
  mealName: z.string(),
  date: mealDate,
  mealRecipeId: mealRecipeId.optional(),
  parentRecipeId: recipeShortcode,
  parentRecipeName: z.string(),
  lineIndex: z.number().int().nonnegative(),
});
export type UnexpandedSubRecipe = z.infer<typeof unexpandedSubRecipeOut>;

export const shoppingListInput = z.object({
  from: mealDate,
  to: mealDate,
  excludedMealIds: z.array(mealShortcode).optional(),
});

export const shoppingListItem = aggregatedNeedOut
  .omit({ sources: true })
  .extend({
    membership: z.enum(["buy", "usuallyOnHand", "covered"]),
    /** In meal order, the order stock is allocated in. */
    perMeal: z.array(shoppingListContribution),
  });
export type ShoppingListItem = z.infer<typeof shoppingListItem>;

export const shoppingListOut = z.object({
  from: mealDate,
  to: mealDate,
  meals: z.array(
    z.object({
      id: mealShortcode,
      displayName: z.string(),
      date: mealDate,
    }),
  ),
  items: z.array(shoppingListItem),
  /**
   * Sum of fractional consumption cost across priced buy rows only. Optional
   * purchases (`shortfall` 0, `shortfallUpper` above it) are left out.
   * `pricedItems` vs the buy-row count makes it honest — a partial estimate
   * must not read as the whole trip's cost.
   */
  estimatedTotal: money,
  /**
   * Sum of whole-package checkout cost (with overages) across the buy rows
   * whose package price is known: `checkoutPricedItems` of them. Partial when
   * that is below the buy-row count.
   */
  checkoutTotal: money,
  pricedItems: z.number().int(),
  checkoutPricedItems: z.number().int().optional(),
  /** Sub-recipes whose ingredients this list could NOT account for. */
  unexpanded: z.array(unexpandedSubRecipeOut),
  /** Interactive choice / sub-recipe / optional decision points for planned meals. */
  decisionNodes: z.array(shoppingListDecisionNode),
  /**
   * Meals inside the range that contribute nothing because of their
   * `mealKind` — you aren't shopping for a night you're eating out, and a
   * leftovers night's ingredients were bought when the meal was first cooked.
   * Disclosed rather than silently dropped: a renderer-intrinsic omission has
   * to be visible, or the list reads as complete when it isn't.
   */
  omittedMeals: z.array(
    z.object({
      id: mealShortcode,
      displayName: z.string(),
      date: mealDate,
      omission: z.object({
        reason: mealKindSchema.exclude(["cooked"]),
        label: z.string(),
      }),
    }),
  ),
});
export type ShoppingListOut = z.infer<typeof shoppingListOut>;

export const mealStockInput = z.object({ mealId: mealShortcode });

const mealStockItem = shoppingListItem
  .pick({ basisUnit: true, presentation: true })
  .extend({
    key: z.string(),
    name: z.string(),
    status: z
      .enum(["missing", "unknown", "staple", "covered"])
      .meta({ id: "MealStockItemStatus" }),
    need: stockRangeOut.nullable(),
    available: stockRangeOut.nullable(),
    missing: stockRangeOut.nullable(),
    /** True when this meal also has an unmeasured contribution (such as "to taste") alongside a measured amount. */
    hasUnmeasuredNeed: z.boolean().default(false),
    /** Earlier meals that actually drew on this item's stock, in allocation order. */
    earlierMeals: z.array(
      z.object({
        mealId: mealShortcode,
        mealName: z.string(),
        date: mealDate,
        used: stockRangeOut,
      }),
    ),
  })
  .meta({ id: "MealStockItem" });
export type MealStockItem = z.infer<typeof mealStockItem>;

export const mealStockOut = z.object({
  mealId: mealShortcode,
  from: mealDate,
  date: mealDate,
  /** Number of ingredient rows with a confirmed purchase needed. */
  toBuy: z.number().int().nonnegative(),
  /** Missing first, then unknown quantities, assumed staples, and covered stock. */
  items: z.array(mealStockItem),
  unexpanded: z.array(unexpandedSubRecipeOut.omit({ mealRecipeId: true })),
});
export type MealStockOut = z.infer<typeof mealStockOut>;

/** The report block key prefix of one prepared recipe's portions, followed by its mealRecipeId. */
export const MEAL_PORTIONS_BLOCK_KEY = "portions:";
