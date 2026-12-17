import { z } from "zod";
import { amount } from "./codec";
import {
  ingredientShortcode,
  productShortcode,
  recipeShortcode,
} from "./identifiers";
import { moneyNullable } from "./money";
import { subRecipeDecisionMode } from "./recipe-shared";

const ingredientAvailabilityStatus = z.enum([
  "ok",
  "short",
  "missing",
  "unconvertible",
  /**
   * A sub-recipe reference that could NOT be expanded — not "we don't do
   * sub-recipes". An expandable one contributes its ingredients as ordinary
   * rows and emits no placeholder. Excluded from coverage on purpose: you
   * can't score what you can't see.
   */
  "subrecipe",
]);
export type IngredientAvailabilityStatus = z.infer<
  typeof ingredientAvailabilityStatus
>;

/** The wording of each verdict, shared by every surface that prints one. */
export const AVAILABILITY_STATUS_LABELS = {
  ok: "Have enough",
  short: "Short",
  missing: "Need to buy",
  unconvertible: "Can't compare units",
  subrecipe: "Sub-recipe",
} as const satisfies Record<IngredientAvailabilityStatus, string>;

/** Whether planning coverage comes from counted stock or a staple assumption. */
const availabilitySource = z.enum(["inventory", "assumed"]);

/** Incomplete authored recipe information that must remain visible. */
const quantityIssue = z.enum(["missingAmount", "incompatibleNeedUnits"]);
export type QuantityIssue = z.infer<typeof quantityIssue>;

/** Why a sub-recipe's ingredients are absent. Mirrors `WNeedsBlockReason`. */
export const subRecipeBlockReason = z.enum([
  "cycle",
  "missingYield",
  "unknownRecipe",
  "unscalable",
  "noAmount",
]);
export type SubRecipeBlockReason = z.infer<typeof subRecipeBlockReason>;

export const needViaOut = z.object({
  recipeId: recipeShortcode,
  name: z.string(),
});
export type NeedVia = z.infer<typeof needViaOut>;

export const decisionSourceSchema = z.enum([
  "primary",
  "recipe_default",
  "decision",
]);

export const decisionNodeOptionOut = z.object({
  optionIndex: z.number().int().nonnegative().nullable(),
  kind: z.enum(["ingredient", "recipe"]),
  targetId: z.string(),
  name: z.string(),
  amount: amount.nullable(),
  modifier: z.string().nullable(),
  isRecipeDefault: z.boolean(),
});

const decisionNodeOut = z.object({
  lineIndex: z.number().int().nonnegative(),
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
});
export type DecisionNode = z.infer<typeof decisionNodeOut>;

const quantityFamily = z.enum(["weight", "volume", "count"]);

const unitSystem = z.enum(["metric", "us", "count"]);

const displayUnitOut = z.object({
  unit: z.string(),
  perBasis: z.number().positive(),
  system: unitSystem,
  family: quantityFamily,
});
export type DisplayUnit = z.infer<typeof displayUnitOut>;

const packagePresentationOut = z.object({
  size: amount,
  basisPerPackage: z.number().positive(),
  noun: z.string().nullable(),
  productId: productShortcode.nullable(),
  packagePrice: moneyNullable,
  otherSizes: z.array(amount),
});
export type PackagePresentation = z.infer<typeof packagePresentationOut>;

const quantityPresentationOut = z.object({
  family: quantityFamily,
  primary: displayUnitOut,
  secondary: displayUnitOut.nullable(),
  equivalents: z.array(displayUnitOut),
  package: packagePresentationOut.nullable(),
});
export type QuantityPresentation = z.infer<typeof quantityPresentationOut>;

/** The exact product chosen for a need. `name` is null when it isn't linked to the ingredient. */
const chosenProductOut = z.object({
  id: productShortcode,
  name: z.string().nullable(),
});

/** What sets apart two rows of one ingredient. Absent on an ordinary row. */
const needIdentity = {
  product: chosenProductOut.nullable().optional(),
  /** The alternate ingredient meeting this need in place of `name`. */
  alternateName: z.string().nullable().optional(),
};

const ingredientAvailabilityOut = z.object({
  ...needIdentity,
  ingredientId: ingredientShortcode.nullable(),
  name: z.string(),
  need: amount.nullable(),
  basisUnit: z.string().nullable(),
  needValue: z.number().nullable(),
  /** High bound of a ranged need. `status` and `covered` read the low bound, `needValue`. */
  needUpperValue: z.number().nullable().optional(),
  haveValue: z.number().nullable(),
  status: ingredientAvailabilityStatus,
  usuallyOnHand: z.boolean(),
  covered: z.boolean(),
  availabilitySource: availabilitySource.nullable(),
  quantityIssues: z.array(quantityIssue),
  via: z.array(needViaOut),
  /** Set only on `subrecipe` rows — why the expansion failed. */
  blockedReason: subRecipeBlockReason.nullable(),
  /** Option index of the alternate ingredient that satisfied/improved coverage. */
  satisfiedByOptionIndex: z.number().int().nonnegative().nullable().optional(),
  /** Fractional consumption cost of the shortfall when pricing is loaded. */
  estimatedCost: moneyNullable.optional(),
  /** Whole-package checkout cost of the shortfall when package pricing is available. */
  checkoutCost: moneyNullable.optional(),
  /** Multi-unit + retail package presentation metadata. */
  presentation: quantityPresentationOut.nullable().optional(),
});
export type IngredientAvailability = z.infer<typeof ingredientAvailabilityOut>;

/** The ingredient, plus the exact product or alternate that sets its row apart. */
export const needRowLabel = (
  row: Pick<IngredientAvailability, "name" | "product" | "alternateName">,
): string => {
  if (row.product)
    return `${row.name} · ${row.product.name ?? "unlinked product"}`;
  return row.alternateName
    ? `${row.name} · using ${row.alternateName}`
    : row.name;
};

/**
 * @public Names the generated StockRangeOut used by Apple meal rows.
 * Equal bounds mean an exact quantity in the row's basis unit.
 */
export const stockRangeOut = z.object({
  least: z.number().nonnegative(),
  most: z.number().nonnegative(),
});
export type StockRange = z.infer<typeof stockRangeOut>;

/**
 * One contribution's turn at the row's stock. Contributions take turns in meal
 * order, so each opens with what the one before it left and no stock is counted
 * twice. When exact, `opening = used + left` and `demand = used + unmet`.
 */
const needAllocationOut = z.object({
  /**
   * What this contribution adds to the plan. Below its `needValue` when an
   * earlier one already takes the source for another part (lime zest, then juice).
   */
  demand: stockRangeOut,
  opening: stockRangeOut,
  used: stockRangeOut,
  left: stockRangeOut,
  unmet: stockRangeOut,
});

/** Why a contribution has no `allocation`. */
const unallocatedReason = z.enum([
  "missingAmount",
  "optional",
  "unmeasured",
  "incompatibleNeeds",
  "incomparableStock",
]);
export type UnallocatedReason = z.infer<typeof unallocatedReason>;

/** The allocation half of a contribution, shared by every shape that carries one. */
export const contributionAllocation = {
  allocation: needAllocationOut.nullable().optional(),
  unallocatedReason: unallocatedReason.nullable().optional(),
};

/** One product whose stock can meet a row's need. */
const matchingStockOut = z.object({
  productId: productShortcode,
  name: z.string().nullable(),
  /** Null when none of this product's stock compares with the need. */
  quantities: z
    .object({
      /** Recorded stock, in the row's `basisUnit`. */
      onHand: z.number().nonnegative(),
      /** Held by other rows of this list that are served first, such as an exact product choice. */
      reserved: stockRangeOut,
      /** What they left for this one. */
      opening: stockRangeOut,
      used: stockRangeOut,
      left: stockRangeOut,
    })
    .nullable(),
  /** Recorded entries left out of `quantities` because their unit does not convert. */
  incomparable: z.array(amount),
});
export type MatchingStock = z.infer<typeof matchingStockOut>;

export const aggregatedNeedOut = z.object({
  /**
   * Unique among the rows, and stable for check-off. The ingredient id unless
   * the ingredient spans several rows (an exact product, an alternate).
   */
  key: z.string().optional(),
  ...needIdentity,
  ingredientId: ingredientShortcode.nullable(),
  name: z.string(),
  /** Category name of the ingredient's primary linked product (for aisle grouping). */
  categoryName: z.string().nullable(),
  basisUnit: z.string().nullable(),
  needValue: z.number().nullable(),
  /** High bound of a ranged need. `status` and `covered` read the low bound, `needValue`. */
  needUpperValue: z.number().nullable().optional(),
  haveValue: z.number().nullable(),
  status: ingredientAvailabilityStatus,
  usuallyOnHand: z.boolean(),
  covered: z.boolean(),
  availabilitySource: availabilitySource.nullable(),
  quantityIssues: z.array(quantityIssue),
  shortfall: z.number().nullable(),
  /**
   * The most this could be short, when the need is a range stock does not fully
   * cover. With `shortfall` at 0, buying is optional.
   */
  shortfallUpper: z.number().nullable().optional(),
  /**
   * What the fractional shortfall would cost to consume, in dollars. Prices
   * `shortfallUpper` when present.
   *
   * Null whenever the answer isn't known — no product, no price, or no unit
   * path from the ingredient's basis unit to money. Deliberately NOT zero: a
   * zero would sum into a trip total and quietly understate it, which is the
   * same lie `shortfall: null` exists to avoid.
   */
  estimatedCost: moneyNullable,
  /**
   * What buying whole packages (with overages) to cover the same quantity would
   * cost at checkout, in dollars. Null when no package has a known price; never
   * a copy of `estimatedCost`.
   */
  checkoutCost: moneyNullable,
  /** Multi-unit & retail-package presentation computed from the ingredient's product graph. */
  presentation: quantityPresentationOut.nullable(),
  /** Option index of the alternate ingredient that satisfied/improved coverage. */
  satisfiedByOptionIndex: z.number().int().nonnegative().nullable().optional(),
  /** The stock behind `haveValue`, one entry per product, in the order it is used. */
  stock: z.array(matchingStockOut).optional(),
  sources: z.array(
    z.object({
      lineIndex: z.number().int(),
      /**
       * What this contribution takes on its own. Co-product parts of one
       * source (lime zest and lime juice) overlap, so these can sum past the
       * item's `needValue`.
       *
       * Null for amount-less or incompatible-unit recipe contributions.
       */
      needValue: z.number().nullable(),
      needUpperValue: z.number().nullable().optional(),
      /** The authored quantity, retained even when it cannot be summed. */
      amount: amount.nullable(),
      via: z.array(needViaOut),
      ...contributionAllocation,
    }),
  ),
});
export type AggregatedNeed = z.infer<typeof aggregatedNeedOut>;

const blockedSubRecipeOut = z.object({
  recipeId: recipeShortcode,
  name: z.string(),
  reason: subRecipeBlockReason,
  amount: amount.nullable(),
  via: z.array(needViaOut),
  lineIndex: z.number().int(),
});
export type BlockedSubRecipe = z.infer<typeof blockedSubRecipeOut>;

export const recipeAvailabilityOut = z.object({
  recipeId: recipeShortcode,
  recipeName: z.string(),
  coverage: z.number(),
  totalIngredients: z.number().int(),
  availableIngredients: z.number().int(),
  ingredients: z.array(ingredientAvailabilityOut),
  missing: z.array(z.string()),
  /** Omitted count: sub-recipe references excluded from `coverage`. */
  unexpandedSubRecipes: z.number().int(),
});
export type RecipeAvailability = z.infer<typeof recipeAvailabilityOut>;

export const recipeAvailabilityListOut = z.array(recipeAvailabilityOut);
