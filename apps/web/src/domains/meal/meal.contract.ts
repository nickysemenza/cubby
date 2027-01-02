import { operationReceiptKey, plainDate } from "@cubby/schemas/base-entity";
import { dateTime } from "@cubby/schemas/codec";
import { mealFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/meal";
import {
  compactNutrientEstimate,
  compactNutrition,
  logMealInput,
  logMealOut,
} from "@cubby/schemas/diary";
import {
  imageShortcode,
  ledgerPartyShortcode,
  mealShortcode,
  placeShortcode,
  recipeShortcode,
} from "@cubby/schemas/identifiers";
import * as schemas from "@cubby/schemas/meal";
import {
  mealKindSchema,
  mealTypeSchema,
} from "@cubby/schemas/meal-classification";
import { MAX_INTAKE_RANGE_DAYS } from "@cubby/schemas/meal-entry-change";
import {
  applyEntryChangeInput,
  applyEntryChangeOut,
  entryChangeOut,
  intakeRangeInput,
  intakeRangeOut,
  mealEntryFields,
  previewEntryChangeInput,
} from "@cubby/schemas/meal-entry-change";
import { restaurantPlaceInput } from "@cubby/schemas/values/meal-restaurant";
import { sourceTransactionRecordShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const addRecipeNutritionDetail = z
  .enum(["none", "kcal", "macros", "full"])
  .default("none");

const planRecipeOut = z.object({
  id: mealShortcode,
  mealRecipeId: schemas.mealRecipeIdInput.shape.id.describe(
    "New meal-recipe occurrence ID; use it for meal_recipe update or remove.",
  ),
  name: z.string(),
  coverage: z.object({
    cost: compactNutrientEstimate,
    kcal: compactNutrientEstimate,
  }),
  nutrition: compactNutrition.optional(),
});

export const mealDuplicateInput = z.object({
  mealId: mealShortcode,
  date: plainDate
    .optional()
    .describe("Day for the copy; defaults to the source meal's day"),
});

export const mealCopyRangeInput = z.object({
  from: plainDate.describe("First day to copy, inclusive"),
  to: plainDate.describe("Last day to copy, inclusive"),
  targetFrom: plainDate.describe(
    "Day the range's first day lands on; later days keep their offset",
  ),
});
const mealCopyRangeOut = z.object({
  copied: z.number().int().nonnegative(),
  mealIds: z.array(mealShortcode),
  skippedPortions: z
    .number()
    .int()
    .nonnegative()
    .describe(
      "Portions not copied because their source or target meal was outside the range",
    ),
});

export const dailyIntakeInput = z.object({
  date: plainDate,
  partyId: ledgerPartyShortcode,
  nutrition: z.enum(["macros", "full"]).default("macros"),
  includeFoods: z.boolean().default(false),
});
const dailyIntakeOut = z.object({
  date: plainDate,
  partyId: ledgerPartyShortcode,
  asOf: dateTime,
  nextTransitionAt: dateTime.nullable(),
  status: z.enum(["planned", "logged", "partial"]),
  hasEstimates: z.boolean(),
  projectedHasEstimates: z.boolean(),
  nutrition: compactNutrition.nullable(),
  projectedNutrition: compactNutrition.nullable(),
  meals: z.array(
    z.object({
      mealId: mealShortcode,
      name: z.string(),
      hasEstimates: z.boolean(),
      projectedHasEstimates: z.boolean(),
      nextTransitionAt: dateTime.nullable(),
      nutrition: compactNutrition,
      projectedNutrition: compactNutrition,
      foods: z
        .array(
          z.object({
            ...mealEntryFields,
            nextTransitionAt: dateTime.nullable(),
          }),
        )
        .optional(),
    }),
  ),
});

const shelfPoint = z.object({ lat: z.number(), lng: z.number() });

const photoShelfContextInput = z.object({
  from: plainDate,
  to: plainDate,
  includeHome: z.boolean().optional(),
});

const photoShelfContextOutput = z.object({
  charges: z.array(
    z.object({
      sourceTransactionRecordId: sourceTransactionRecordShortcode,
      statementDate: plainDate,
      amount: z.number().positive(),
      displayMerchant: z.string(),
      searchTerms: z.array(z.string()).min(1).max(3),
      accountLabel: z.string().nullable(),
      ambiguousGroupKey: z.string().nullable(),
      matchedPlace: z
        .object({
          placeId: placeShortcode,
          name: z.string(),
          latitude: z.number().nullable(),
          longitude: z.number().nullable(),
        })
        .nullable(),
    }),
  ),
  linkedMealsNeedingInfo: z.array(
    z.object({
      mealId: mealShortcode,
      date: plainDate,
      mealType: mealTypeSchema.nullable(),
      mealKind: mealKindSchema,
      storedName: z.string().nullable(),
      displayName: z.string(),
      placeId: placeShortcode.nullable(),
      sourceTransactionRecordId: sourceTransactionRecordShortcode.nullable(),
      captureLocation: shelfPoint
        .extend({ horizontalAccuracy: z.number().optional() })
        .nullable(),
      imageIds: z.array(imageShortcode),
    }),
  ),
  home: shelfPoint.extend({ radiusMeters: z.number() }).nullable(),
  recentRecipes: z.array(
    z.object({
      recipeId: recipeShortcode,
      name: z.string(),
      date: plainDate,
      mealType: mealTypeSchema.nullable(),
    }),
  ),
});

const linkRestaurantInput = z.object({
  idempotencyKey: operationReceiptKey,
  mealId: mealShortcode,
  sourceTransactionRecordId: sourceTransactionRecordShortcode,
  place: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("existing"), placeId: placeShortcode }),
    restaurantPlaceInput.extend({ kind: z.literal("poi") }),
  ]),
  setName: z.string().trim().nullable().optional(),
  forceName: z.boolean().optional(),
  setMealKind: z.enum(["eating_out", "takeout"]).nullable().optional(),
});

const linkRestaurantOutput = z.object({
  mealId: mealShortcode,
  name: z.string().nullable(),
  displayName: z.string(),
  placeId: placeShortcode,
  placeName: z.string(),
  placeCreated: z.boolean(),
  sourceTransactionRecordId: sourceTransactionRecordShortcode,
});

export const mealContract = defineContract(
  "meal",
  {
    photoShelfContext: query({
      exposure: "view",
      native: { method: "mealPhotoShelfContext" },
      input: photoShelfContextInput,
      output: photoShelfContextOutput,
    }),
    linkRestaurant: mutation({
      note: "The photo shelf links a restaurant and charge after the member reviews the match.",
      exposure: "view",
      native: { method: "linkMealRestaurant" },
      input: linkRestaurantInput,
      output: linkRestaurantOutput,
      invalidates: ["meal", "place"],
    }),
    // Bounded Home summary; see expense.monthlySummary.
    getNutrition: query({
      native: true,
      exposure: "view",
      note: "Home macro tiles for a meal or a household day; agents read nutrition_read.daily_intake per person and nutrition_read.preparations_detail per meal",
      input: schemas.mealNutritionInput,
      output: schemas.mealNutritionOut,
      cache: {
        tags: [
          ["meal", "getNutrition"],
          ["product"],
          ["ingredient"],
          ["recipe"],
          ["ledgerParty"],
        ],
      },
    }),
    saveFoods: mutation({
      note: "Save all reviewed diary drafts together from the interactive editor. Agents use nutrition.save_food for individual entries.",
      exposure: "view",
      command: { label: "Save foods", confirmation: null },
      input: z.object({
        entries: z.array(schemas.saveMealFoodInput).min(1).max(64),
      }),
      output: z.object({ saved: z.number().int() }),
      invalidates: ["meal"],
    }),
    saveFood: mutation({
      native: {
        method: "saveDiaryFood",
        doc: "Save one direct food and preserve omitted evidence.",
      },
      description:
        "Add or update a food entry on a Meal using its declared amount and nutrition fields. Read daily_intake afterward to confirm the saved meal.",
      command: { label: "Save food", confirmation: null },
      input: schemas.saveMealFoodInput,
      output: schemas.mealFoodMutationOut,
      invalidates: ["meal"],
    }),
    removeFood: mutation({
      description:
        "Remove one food entry from a Meal. Read the Meal afterward to confirm the intended entry was removed.",
      command: { label: "Remove food", confirmation: null },
      input: schemas.removeMealFoodInput,
      output: schemas.mealFoodMutationOut,
      invalidates: ["meal"],
    }),
    setIntakeIntent: mutation({
      native: true,
      description:
        "Override the intake intent (`logged`, `planned`, or `skipped`) of one direct food entry or recipe portion. Explicit `logged` counts immediately, `planned` affects projected totals until the meal's usual household mealtime (then becomes `assumed_eaten`), and `skipped` excludes the entry from both actual and projected totals without deleting it.",
      command: { label: "Set intake status", confirmation: null },
      input: schemas.setMealIntakeIntentInput,
      output: schemas.setMealIntakeIntentOut,
      invalidates: ["meal"],
    }),
    getByDateRange: query({
      exposure: "view",
      note: "entity_read.list on meals filtered by mealDate",
      input: schemas.mealDateRange,
      output: z.array(mealFieldEnvelopeSchemas.list),
    }),
    upcomingSummary: query({
      exposure: "view",
      input: schemas.mealDateRange,
      output: schemas.upcomingMealSummaryOut,
    }),
    getPreparations: query({
      native: true,
      exposure: "view",
      input: schemas.getMealPreparationsInput,
      output: schemas.getMealPreparationsOut,
      cache: { tags: [["meal", "getPreparations"], ["recipe"]] },
    }),
    getStock: query({
      native: { method: "mealStock" },
      description:
        "Read what a single meal needs to buy after earlier meals take their share of recorded stock. Returns confirmed purchase count, ordered ingredient stock, the earlier meals that drew it down, and any recipe gaps.",
      input: schemas.mealStockInput,
      output: schemas.mealStockOut,
      cache: {
        tags: [
          ["meal", "getStock"],
          ["recipe"],
          ["product"],
          ["ingredient"],
          ["inventory"],
        ],
      },
    }),
    getShoppingList: query({
      native: { method: "mealShoppingList" },
      description:
        "Use this when the user asks what to buy or what they are short on for planned meals in a date range. It compares aggregate recipe needs with recorded inventory. Usually-on-hand ingredients are assumed available, listed separately, and excluded from shopping estimates; assumptions never represent recorded stock. Quantity issues and blocked sub-recipes disclose incomplete information. Do not invoke it to add arbitrary manual household shopping items.",
      input: schemas.shoppingListInput,
      output: schemas.shoppingListOut,
    }),
    addRecipe: mutation({
      exposure: "view",
      note: "Meal form shortcut; agents plan recipes through nutrition.plan_recipe",
      command: {
        label: "Add recipe",
        confirmation: null,
        booleanInputs: ["convertToCooked"],
        inputs: [
          {
            kind: "record",
            key: "recipeId",
            label: "Recipe",
            entity: "recipe",
          },
          {
            kind: "number",
            key: "scale",
            label: "Scale",
            initial: 1,
            min: 0.01,
          },
        ],
      },
      input: schemas.mealAddRecipeInput,
      output: mealFieldEnvelopeSchemas.list,
      invalidates: ["meal"],
    }),
    updateRecipe: mutation({
      description:
        "Adjust a planned recipe's scale or sort order within its meal.",
      command: {
        label: "Change scale",
        confirmation: null,
        inputs: [
          {
            kind: "number",
            key: "scale",
            label: "Scale",
            initial: null,
            min: 0.01,
          },
        ],
      },
      input: schemas.mealUpdateRecipeInput,
      output: mealFieldEnvelopeSchemas.list,
      invalidates: ["meal"],
    }),
    removeRecipe: mutation({
      description: "Remove a planned recipe from its meal.",
      command: { label: "Remove recipe", confirmation: null },
      input: schemas.mealRecipeIdInput,
      output: mealFieldEnvelopeSchemas.list,
      invalidates: ["meal"],
    }),
    // Copies are plans: planned portions, no images, appended to the target days.
    duplicate: mutation({
      description:
        "Copy a Meal and its food entries to the requested date. The new Meal is a separate record; inspect it before further edits.",
      command: { label: "Duplicate meal", confirmation: null },
      input: mealDuplicateInput,
      output: mealFieldEnvelopeSchemas.list,
      invalidates: ["meal"],
    }),
    copyRange: mutation({
      description:
        "Copy Meals from the selected date range to the requested destination dates. This creates new Meal records; inspect the returned ids before retrying.",
      command: { label: "Copy meals", confirmation: null },
      input: mealCopyRangeInput,
      output: mealCopyRangeOut,
      invalidates: ["meal"],
    }),
    savePreparation: mutation({
      description:
        "Record measured yield and portions served from one planned recipe occurrence. Each portion may declare `intakeIntent` (`logged`, `planned`, or `skipped`); legacy `confirmed` remains accepted. Explicit `logged` counts immediately, `planned` affects projection until the target meal's usual household mealtime (then becomes `assumed_eaten`), and `skipped` is excluded from actual, projected, and batch totals.",
      command: { label: "Save preparation", confirmation: null },
      input: schemas.saveMealRecipePreparationInput,
      output: schemas.saveMealRecipePreparationOut,
      invalidates: ["meal"],
    }),
    // Agent-facing (MCP `nutrition`, `meal_recipe`).
    /** One person's daily nutrition, one line per meal plus a daily total. */
    dailyIntake: query({
      description:
        "One person's daily nutrition with one line per meal, actual consumed totals (`nutrition`), and projected totals (`projectedNutrition`). Defaults to macros: kcal plus protein/carbs/fat/fiber in grams. Set includeFoods for food breakdowns with per-food `intakeState` (`logged`, `assumed_eaten`, `planned`, `skipped`), its `entry` handle for later edits, source references, nutrition provenance and original evidence, or nutrition=full for all nutrients. Uses a single `asOf` instant in the household timezone: explicit logs count immediately, planned entries count in projection until usual household mealtime then assume eaten, and skipped entries are excluded. No assigned intake returns nutrition=null and meals=[]. Nutrient null means unavailable, pending means not calculated, and partial bounds describe only known contributions (not bounds on missing food). Exact values are numbers; ranges retain lower/upper. No cost or preparation detail is included.",
      input: dailyIntakeInput,
      output: dailyIntakeOut,
    }),
    /** One person's entries across many days, one compact row each. */
    intakeRange: query({
      native: {
        method: "diaryIntakeRange",
        doc: "Page through intake for one person, including source evidence.",
      },
      description: `One person's diary entries across up to ${MAX_INTAKE_RANGE_DAYS} days, one compact row per food or recipe portion, oldest day first. Each row carries its \`entry\` handle, source references, amount, intake state and original evidence, so this finds entries to relink or deduplicate without reading each day. \`sourceKinds\` narrows to, for example, manual entries. Defaults to kcal only. Follow nextCursor with the same inputs; every page resolves intake states at the first page's \`asOf\`. Rows include skipped and planned entries, so add up days with nutrition_read.daily_intake instead.`,
      input: intakeRangeInput,
      output: intakeRangeOut,
    }),
    /** Compute a relink or duplicate removal without writing it. */
    previewEntryChange: query({
      native: {
        method: "previewDiaryEntryChange",
        doc: "Compare selected rows and daily totals before applying any changes.",
      },
      description:
        "Review a correction to existing diary entries before nutrition.apply_entry_change. `relink` points direct food entries at the Product or Ingredient they really were; `resolveDuplicates` keeps one row and removes others of the same eater and day. Returns each row before and after, nutrients that become unknown, day totals per eater, and the `fingerprint` to apply. The recorded amount is used as entered: supply a reviewed `amount` when its unit means nothing to the target. Evidence is kept but never used to convert. Nothing is matched or merged automatically.",
      input: previewEntryChangeInput,
      output: entryChangeOut,
    }),
    applyEntryChange: mutation({
      native: {
        method: "applyDiaryEntryChange",
        doc: "Apply exactly the change reviewed by the member.",
      },
      description:
        "Apply a reviewed nutrition_read.preview_entry_change by its `fingerprint`. The change is recomputed under lock and refused with CONFLICT, writing nothing, when an entry, the target, its conversions or its nutrition differ from the preview; preview again and have the person review the new result. Linked entries follow later catalog edits automatically.",
      command: {
        label: "Apply entry change",
        confirmation:
          "Relink or remove the reviewed diary entries? Removed entries leave the day's totals.",
      },
      input: applyEntryChangeInput,
      output: applyEntryChangeOut,
      invalidates: ["meal"],
    }),
    /** Everything one person or table ate at once, on one meal. */
    logMeal: mutation({
      description:
        "Log one eating event in a single call: direct foods plus portions of existing or newly cooked recipe batches, for one or more eaters. Everything lands on the one Meal for `date` and `mealType` (or `targetMealId`), or nothing is written. `idempotencyKey` is required: reuse it only to retry the same event. Keep what the person originally said in a food's `evidence` (serving, grams, local time, label nutrients, estimate basis); it never changes the calculation. Omit unknown nutrients, and send 0 only for a known zero. Returns the new child ids in input order.",
      command: { label: "Log meal", confirmation: null },
      input: logMealInput,
      output: logMealOut,
      invalidates: ["meal"],
    }),
    /** `getPreparations` with every totals block trimmed to `nutrition`. */
    preparationsDetail: query({
      description:
        "Recipe preparations made by or served at a meal, including projected and confirmed nutrition. `nutrition` trims every totals block: `full` (default) carries all 22 nutrients, `macros` keeps kcal/protein/carbs/fat/fiber, `kcal` keeps only calories, and `none` keeps cost alone. For per-person daily intake use nutrition_read.daily_intake.",
      input: schemas.getMealPreparationsMcpInput,
      output: schemas.getMealPreparationsMcpOut,
    }),
    /** Plan a recipe into a meal; compact identity + coverage, nutrients on request. */
    planRecipe: mutation({
      description:
        "Plan a recipe into a meal at a scale multiplier (1 = as written), optionally setting estimatedYieldGrams for per-gram portion scaling. Returns compact meal identity plus cost/kcal coverage. Nutrition defaults to none; request kcal, macros, or full when needed.",
      command: { label: "Plan recipe", confirmation: null },
      input: schemas.mealAddRecipeInput.extend({
        nutrition: addRecipeNutritionDetail,
      }),
      output: planRecipeOut,
      invalidates: ["meal"],
    }),
  },
  { exposure: "capability", mcpToolGroup: "nutrition" },
);
