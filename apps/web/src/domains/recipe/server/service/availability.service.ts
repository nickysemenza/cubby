import type {
  WAvailabilityAlternate,
  WAvailabilityGroup,
  WAvailabilityGroupResult,
  WAvailabilityNeed,
  WAvailabilityProduct,
  WDerivedNeedItem,
  WDisplayUnit,
  WNeedsInput,
  WQuantityPresentation,
} from "@cubby/recipebridge";
import type {
  AggregatedNeed,
  BlockedSubRecipe,
  DecisionNode,
  DisplayUnit,
  IngredientAvailability,
  MatchingStock,
  NeedVia,
  QuantityIssue,
  QuantityPresentation,
  RecipeAvailability,
} from "@cubby/schemas/availability";
import type { Amount, DerivedPart } from "@cubby/schemas/codec";
import type { RecipeId } from "@cubby/schemas/identifiers";
import {
  type IngredientId,
  ingredientShortcode,
  type IngredientShortcode,
  parseShortcodeFor,
  type ProductShortcode,
  productShortcode,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  DensityQualifier,
  IngredientUsage,
  RecipeDecisions,
} from "@cubby/schemas/recipe-shared";
import { uniq } from "es-toolkit";

import {
  type AvailabilityIngredient,
  getIngredientAvailabilityInputs,
} from "~/domains/ingredient/server/repo/ingredient-with-food";
import { getInventoryForIngredients } from "~/domains/inventory/server/repo/crud";
import {
  type CostingRecipeGraph,
  getRecipesForCosting,
  getSubRecipeClosure,
} from "~/domains/recipe/server/repo/crud";
import {
  fromWAmount,
  recipeWasmInput,
  toWAmount,
  toWProductInput,
} from "~/lib/recipe-costing";
import {
  collectDecisionSubstituteIds,
  toWRecipeDecisions,
} from "~/lib/recipe-decisions";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllPresent,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  convertDerivedNeeds,
  evaluateAvailability,
  expandRecipeNeeds,
} from "~/server/lib/recipe-availability";

/** One planned recipe to make, at a scale, with optional cook/plan decisions. */
export type PlannedLine = {
  recipeId: RecipeShortcode;
  scale: number;
  decisions?: RecipeDecisions;
};

type NeedAlternateOption = {
  optionIndex: number;
  originalIngredientId?: IngredientShortcode;
  ingredientId: IngredientShortcode;
  name: string;
  amount: Amount | null;
  /** See `NeedContribution.coProductPart`. */
  coProductPart: DerivedPart | null;
};

/** One ingredient need produced by one planned line. */
type NeedContribution = {
  ingredientId: IngredientShortcode;
  name: string;
  /** `null` for an amount-less line ("salt, to taste"). */
  amount: Amount | null;
  lineIndex: number;
  linePath?: string;
  alternateOnly?: boolean;
  via: NeedVia[];
  optional: boolean;
  usage: IngredientUsage | null;
  densityQualifier: DensityQualifier | null;
  /**
   * The part of `ingredientId` this need consumes, set when a derived
   * co-product (lime zest, lime juice) was rewritten onto its source. Null
   * consumes the ingredient outright.
   */
  coProductPart: DerivedPart | null;
  /** The exact product chosen for this line; nothing else can meet the need. */
  productId: ProductShortcode | null;
  alternateOptions: NeedAlternateOption[];
};

/** A contribution the evaluator can actually score. */
type AmountedContribution = NeedContribution & { amount: Amount };

type NeedGroup = {
  key: string;
  product: AggregatedNeed["product"];
  alternateName: string | null;
  ingredientId: IngredientShortcode;
  name: string;
  categoryName: string | null;
  usuallyOnHand: boolean;
  /** Every authored contribution, including amount-less "to taste" lines. */
  contributions: NeedContribution[];
  /**
   * Contributions carrying an amount, in the order they were sent to WASM —
   * positionally 1:1 with `result.sources`.
   */
  amountedContributions: AmountedContribution[];
  /** Absent when this ingredient was only ever mentioned without an amount. */
  result: WAvailabilityGroupResult | undefined;
  /** `result.stock` with each product named. */
  stock: MatchingStock[];
};

const fromWDisplayUnit = (u: WDisplayUnit): DisplayUnit => ({
  unit: u.unit,
  perBasis: u.per_basis,
  system: u.system,
  family: u.family,
});

const fromWPresentation = (
  p: WQuantityPresentation | null | undefined,
): QuantityPresentation | null => {
  if (!p) return null;
  const pkg = p.package;
  const parsedProductId = pkg?.product_id
    ? productShortcode.safeParse(pkg.product_id)
    : null;
  return {
    family: p.family,
    primary: fromWDisplayUnit(p.primary),
    secondary: p.secondary ? fromWDisplayUnit(p.secondary) : null,
    equivalents: p.equivalents.map(fromWDisplayUnit),
    package: pkg
      ? {
          size: fromWAmount(pkg.size),
          basisPerPackage: pkg.basis_per_package,
          noun: pkg.noun ?? null,
          productId: parsedProductId?.success ? parsedProductId.data : null,
          packagePrice: pkg.package_price ?? null,
          otherSizes: (pkg.other_sizes ?? []).map(fromWAmount),
        }
      : null,
  };
};

const primaryCategoryNameOf = (
  ing: AvailabilityIngredient | undefined,
): string | null => {
  if (!ing) return null;
  for (const prod of ing.product) {
    if (prod.categoryName) return prod.categoryName;
  }
  return null;
};

/** A result's stock, named from the ingredient whose products it was scored on. */
const matchingStockFor = (
  result: WAvailabilityGroupResult | undefined,
  scoredOn: AvailabilityIngredient | undefined,
): MatchingStock[] =>
  (result?.stock ?? []).map((source) => {
    const productId = parseShortcodeFor("product", source.product_id);
    const quantities = source.quantities;
    return {
      productId,
      name: scoredOn?.product.find((p) => p.id === productId)?.name ?? null,
      quantities: quantities
        ? {
            onHand: quantities.on_hand,
            reserved: quantities.reserved,
            opening: quantities.opening,
            used: quantities.used,
            left: quantities.left,
          }
        : null,
      incomparable: source.incomparable.map(fromWAmount),
    };
  });

/** Exact product choices get a row of their own beside the flexible lines. */
const needGroupKey = (
  c: Pick<NeedContribution, "ingredientId" | "productId">,
): string =>
  c.productId ? `${c.ingredientId}|${c.productId}` : c.ingredientId;

/**
 * One evaluated group as rows: itself, plus one per alternate that took over
 * only some of its lines.
 */
export const needGroupsFor = (
  key: string,
  ingredientId: IngredientShortcode,
  all: NeedContribution[],
  withAmount: AmountedContribution[],
  result: WAvailabilityGroupResult | undefined,
  ingMap: ReadonlyMap<IngredientShortcode, AvailabilityIngredient>,
): NeedGroup[] => {
  const ingredient = ingMap.get(ingredientId);
  const productId = all[0]?.productId ?? null;
  const alternateNameOf = (
    contributions: readonly NeedContribution[],
    alternateId: string | null | undefined,
  ): string | null =>
    contributions
      .flatMap((c) => c.alternateOptions)
      .find((opt) => opt.ingredientId === alternateId)?.name ?? null;
  const base = {
    ingredientId,
    product: productId
      ? {
          id: productId,
          name:
            ingredient?.product.find((p) => p.id === productId)?.name ?? null,
        }
      : null,
    name: all[0]?.name ?? "",
    categoryName: primaryCategoryNameOf(ingredient),
    usuallyOnHand: productId === null && (ingredient?.usuallyOnHand ?? false),
  };
  const stockOf = (scored: WAvailabilityGroupResult | undefined) => {
    const alternateId = ingredientShortcode.safeParse(
      scored?.satisfied_by_alternate_id,
    ).data;
    return matchingStockFor(
      scored,
      alternateId ? ingMap.get(alternateId) : ingredient,
    );
  };
  const pick = <T>(list: readonly T[], indices: readonly number[]): T[] =>
    indices.flatMap((index) => list.slice(index, index + 1));

  const splits = result?.alternate_splits ?? [];
  const moved = new Set(splits.flatMap((split) => split.need_indices));
  const kept = withAmount.flatMap((_, index) =>
    moved.has(index) ? [] : [index],
  );
  const movedContributions = new Set<NeedContribution>(
    pick(withAmount, [...moved]),
  );
  return [
    {
      ...base,
      key,
      alternateName: alternateNameOf(all, result?.satisfied_by_alternate_id),
      contributions: all.filter((c) => !movedContributions.has(c)),
      amountedContributions: pick(withAmount, kept),
      result: result && { ...result, sources: pick(result.sources, kept) },
      stock: stockOf(result),
    },
    ...splits.map((split, splitIndex) => {
      const contributions = pick(withAmount, split.need_indices);
      const alternateId = split.result.satisfied_by_alternate_id;
      return {
        ...base,
        key: `${key}|${alternateId}|${splitIndex}`,
        alternateName: alternateNameOf(contributions, alternateId),
        // The alternate's own on-hand assumption is already in its verdict.
        usuallyOnHand: split.result.availability_source === "assumed",
        contributions,
        amountedContributions: contributions,
        result: {
          ...split.result,
          sources: pick(split.result.sources, split.need_indices),
        },
        stock: stockOf(split.result),
      };
    }),
  ];
};

type EvaluatedNeeds = {
  /** One entry per distinct ingredient, in first-appearance order. */
  groups: NeedGroup[];
  blocked: BlockedSubRecipe[];
  decisionNodes: DecisionNode[];
  rootsByShortcode: Map<RecipeShortcode, CostingRecipeGraph>;
};

export const aggregatedNeedSources = (
  group: NeedGroup,
): AggregatedNeed["sources"] => {
  let amountedIndex = 0;
  return group.contributions.flatMap((contribution) => {
    const source = contribution.amount
      ? group.result?.sources[amountedIndex++]
      : undefined;
    const alternateAmount = activeAlternateAmount(group, contribution);
    if (contribution.alternateOnly && !alternateAmount) return [];
    return [
      {
        lineIndex: contribution.lineIndex,
        ...(contribution.linePath === undefined
          ? {}
          : { linePath: contribution.linePath }),
        needValue: source?.need_value ?? null,
        needUpperValue: source?.need_upper_value ?? null,
        amount: alternateAmount ?? contribution.amount,
        via: contribution.via,
        allocation: source?.allocation ?? null,
        unallocatedReason: contribution.amount
          ? (source?.unallocated ?? null)
          : ("missingAmount" as const),
      },
    ];
  });
};

const activeAlternateAmount = (
  group: NeedGroup,
  contribution: NeedContribution,
) =>
  contribution.alternateOptions.find(
    (option) =>
      option.ingredientId === group.result?.satisfied_by_alternate_id &&
      option.optionIndex === group.result?.satisfied_by_option_index &&
      (option.amount?.value ?? 0) > 0,
  )?.amount;

const isActiveContribution = (
  group: NeedGroup,
  contribution: NeedContribution,
) =>
  !contribution.alternateOnly ||
  Boolean(activeAlternateAmount(group, contribution));

const availabilityFieldsForGroup = (group: NeedGroup) => {
  const quantityIssues: QuantityIssue[] = [
    ...(group.contributions.some(
      (c) => c.amount == null && isActiveContribution(group, c),
    )
      ? (["missingAmount"] as const)
      : []),
    ...(group.result?.need_value == null &&
    group.amountedContributions.length > 0
      ? (["incompatibleNeedUnits"] as const)
      : []),
  ];
  return {
    usuallyOnHand: group.usuallyOnHand,
    covered: group.result?.covered ?? group.usuallyOnHand,
    availabilitySource:
      group.result?.availability_source ??
      (group.usuallyOnHand ? ("assumed" as const) : null),
    quantityIssues,
  };
};

const aggregatedNeedForGroup = (group: NeedGroup): AggregatedNeed[] => {
  // Preserve an amount-less ingredient in the result: it cannot produce a
  // numeric purchase quantity, but hiding it would falsely make the list look
  // complete.
  if (group.contributions.length === 0) return [];
  const first = group.contributions.find((c) => isActiveContribution(group, c));
  if (!first) return [];
  const basisUnit = group.result?.basis_unit ?? first?.amount?.unit ?? null;
  const availability = availabilityFieldsForGroup(group);
  return [
    {
      key: group.key,
      product: group.product,
      alternateName: group.alternateName,
      ingredientId: group.ingredientId,
      name: group.name,
      categoryName: group.categoryName,
      basisUnit,
      needValue: availability.quantityIssues.includes("missingAmount")
        ? null
        : (group.result?.need_value ?? null),
      needUpperValue: availability.quantityIssues.includes("missingAmount")
        ? null
        : (group.result?.need_upper_value ?? null),
      haveValue: group.result?.have_value ?? null,
      status: group.result?.status ?? "missing",
      ...availability,
      // This remains the recorded-stock verdict for the known contributions;
      // `quantityIssues` prevents callers from presenting it as a complete
      // purchase requirement.
      shortfall: group.result?.shortfall ?? null,
      shortfallUpper: group.result?.shortfall_upper ?? null,
      // No unit path from the basis unit to money is unknown, not zero;
      // zero would silently understate the trip total.
      estimatedCost:
        availability.quantityIssues.length > 0
          ? null
          : (group.result?.estimated_cost ?? null),
      checkoutCost:
        availability.quantityIssues.length > 0
          ? null
          : (group.result?.checkout_cost ?? null),
      presentation:
        availability.quantityIssues.length > 0
          ? null
          : fromWPresentation(group.result?.presentation),
      satisfiedByOptionIndex: group.result?.satisfied_by_option_index ?? null,
      stock: group.stock,
      // `evaluate_group` builds `sources` positionally 1:1 with the needs it
      // was handed (including under an incoherent basis, which zeroes the
      // values but keeps the vector), so zip by index. `lineIndex` is no longer
      // unique within a group: one line can reach the same ingredient directly
      // and through a sub-recipe.
      sources: aggregatedNeedSources(group),
    },
  ];
};

const recipeIngredientAvailabilityForGroup = (
  group: NeedGroup,
): IngredientAvailability => {
  const activeContributions = group.contributions.filter((c) =>
    isActiveContribution(group, c),
  );
  const first = activeContributions[0];
  const availability = availabilityFieldsForGroup(group);
  if (!first) {
    return {
      ingredientId: group.ingredientId,
      name: group.name,
      need: null,
      basisUnit: null,
      needValue: null,
      haveValue: null,
      status: "missing",
      ...availability,
      quantityIssues: ["missingAmount"],
      via: [],
      blockedReason: null,
      satisfiedByOptionIndex: null,
    };
  }
  // Covered at the low end of a range: the recipe can be made, so any further
  // purchase is optional and costs it nothing.
  const unpriced =
    availability.quantityIssues.length > 0 || group.result?.status === "ok";
  return {
    product: group.product,
    alternateName: group.alternateName,
    ingredientId: group.ingredientId,
    name: group.name,
    need: activeContributions.length === 1 ? first.amount : null,
    basisUnit: group.result?.basis_unit ?? first.amount?.unit ?? null,
    needValue: availability.quantityIssues.includes("missingAmount")
      ? null
      : (group.result?.need_value ?? null),
    needUpperValue: availability.quantityIssues.includes("missingAmount")
      ? null
      : (group.result?.need_upper_value ?? null),
    haveValue: group.result?.have_value ?? null,
    status: group.result?.status ?? "missing",
    ...availability,
    via: first.via,
    blockedReason: null,
    satisfiedByOptionIndex: group.result?.satisfied_by_option_index ?? null,
    estimatedCost: unpriced ? null : (group.result?.estimated_cost ?? null),
    checkoutCost: unpriced ? null : (group.result?.checkout_cost ?? null),
    presentation:
      availability.quantityIssues.length > 0
        ? null
        : fromWPresentation(group.result?.presentation),
  };
};

const toWNeedsRecipe = (
  recipe: CostingRecipeGraph,
): WNeedsInput["recipes"][number] => ({
  ...recipeWasmInput(recipe, getRecipeIngredientName),
  name: recipe.name,
});

const toVia = (via: { recipe_id: string; name: string }[]): NeedVia[] =>
  via.map((v) => ({
    recipeId: parseShortcodeFor("recipe", v.recipe_id),
    name: v.name,
  }));

/**
 * Cross-references planned recipes against current inventory, reconciling units
 * through each linked product's unit mappings, to answer "do I have what this
 * needs, and what am I short?".
 *
 * Sub-recipe expansion, gram-first reconciliation, and the status verdict all
 * run in Rust (recipebridge's `needs` + `availability` modules, sharing the
 * costing engine's conversion kernel). This service owns the DB loads and
 * shapes the batched WASM results.
 *
 * This is the shared engine behind "what can I make?", the nutrition.get_makeable
 * agent tool, and the meal-planning shopping list.
 */
type ExpandedInputs = {
  contributions: NeedContribution[];
  blocked: BlockedSubRecipe[];
  decisionNodes: DecisionNode[];
  rootsByShortcode: Map<RecipeShortcode, CostingRecipeGraph>;
  ingMap: Map<IngredientShortcode, AvailabilityIngredient>;
  inventoryByProduct: Map<string, Amount[]>;
};

const toWNeed = (
  amount: Amount,
  c: AmountedContribution,
  coProductPart: DerivedPart | null,
): WAvailabilityNeed => ({
  amount: toWAmount(amount),
  line_index: c.lineIndex,
  optional: c.optional,
  ...(c.usage ? { usage: c.usage } : {}),
  ...(c.densityQualifier ? { density_qualifier: c.densityQualifier } : {}),
  ...(coProductPart ? { co_product_part: coProductPart } : {}),
});

/**
 * Product inputs keyed by role and product: a primary product sends its
 * selected price (null without pricing) while an alternate's sends its stored
 * price, so the two never share an entry. One batch reuses each entry across
 * every group that names the product instead of rebuilding its food and
 * conversion inputs per recipe.
 */
type ProductInputCache = Map<string, WAvailabilityProduct>;

const productInput = (
  cache: ProductInputCache | undefined,
  role: "primary" | "alternate",
  p: AvailabilityIngredient["product"][number],
  inventoryByProduct: ReadonlyMap<string, Amount[]>,
): WAvailabilityProduct => {
  const cacheKey = `${role}:${p.id}`;
  const cached = cache?.get(cacheKey);
  if (cached) return cached;
  const entry: WAvailabilityProduct = {
    product:
      role === "primary"
        ? toWProductInput({
            ...p,
            price: p.pricing?.effectivePrice ?? null,
            measuredPrices: p.measuredPrices,
            averagePrices: p.averagePrices,
          })
        : toWProductInput(p),
    on_hand: (inventoryByProduct.get(p.id) ?? []).map(toWAmount),
  };
  cache?.set(cacheKey, entry);
  return entry;
};

export const buildAvailabilityGroupInput = (
  key: string,
  ingredientId: IngredientShortcode,
  withAmount: AmountedContribution[],
  ingMap: ReadonlyMap<IngredientShortcode, AvailabilityIngredient>,
  inventoryByProduct: ReadonlyMap<string, Amount[]>,
  productInputs?: ProductInputCache,
): WAvailabilityGroup => {
  const productId = withAmount[0]?.productId ?? null;
  // Candidates must share both their sourcing target and authored slot. The
  // engine scores all candidate needs against one stock group and reports
  // one option index for the result.
  const alternateKey = (option: NeedAlternateOption) =>
    JSON.stringify([
      option.originalIngredientId ?? option.ingredientId,
      option.ingredientId,
      option.optionIndex,
    ]);
  const alternateOptionMeta = new Map<string, NeedAlternateOption>();
  for (const c of withAmount) {
    for (const opt of c.alternateOptions) {
      const candidateKey = alternateKey(opt);
      if (!alternateOptionMeta.has(candidateKey)) {
        alternateOptionMeta.set(candidateKey, opt);
      }
    }
  }
  const alternates: WAvailabilityAlternate[] = Array.from(
    alternateOptionMeta.entries(),
  ).flatMap(([candidateKey, { ingredientId: altId, optionIndex }]) => {
    const altEntry = ingMap.get(altId);
    if (!altEntry) return [];
    // Only the lines that offer this alternate may move to it.
    const eligible = withAmount.flatMap((c, index) => {
      const option = c.alternateOptions.find(
        (opt) => alternateKey(opt) === candidateKey,
      );
      return option
        ? [
            {
              index,
              need: toWNeed(option.amount ?? c.amount, c, option.coProductPart),
            },
          ]
        : [];
    });
    return [
      {
        ingredient_id: altId,
        option_index: optionIndex,
        usually_on_hand: productId === null && altEntry.usuallyOnHand,
        products: altEntry.product
          .filter((p) => productId === null || p.id === productId)
          .map((p) =>
            productInput(productInputs, "alternate", p, inventoryByProduct),
          ),
        needs: eligible.map((entry) => entry.need),
        need_indices: eligible.map((entry) => entry.index),
      },
    ];
  });
  return {
    key,
    usually_on_hand:
      productId === null && (ingMap.get(ingredientId)?.usuallyOnHand ?? false),
    needs: withAmount.map((c) => toWNeed(c.amount, c, c.coProductPart)),
    products: (ingMap.get(ingredientId)?.product ?? [])
      .filter((p) => productId == null || p.id === productId)
      .map((p) =>
        productInput(productInputs, "primary", p, inventoryByProduct),
      ),
    ...(productId ? { pinned: true } : {}),
    ...(alternates.length > 0 ? { alternates } : {}),
  };
};

/**
 * Rewrite derived-ingredient needs onto their source ingredient
 * (`derived_g / yieldFactor`) using ONLY the derived ingredient's own product
 * graph, so source stock covers derived needs and source cup densities are
 * never borrowed. Mutates `contributions` in place.
 *
 * A rewritten need carries its `coProductPart`, so the evaluator buys limes
 * once for zest and juice instead of once each.
 *
 * Fresh vs bottled: a derived ingredient that has stock of its own (bottled
 * lime juice in the pantry), or that a decision substituted in by name, is
 * what the cook reaches for. Its needs stay on it, for every line in the
 * plan, so one ingredient never splits across two shopping rows.
 */
export const rewriteDerivedNeedsOntoSources = (
  contributions: NeedContribution[],
  {
    ingMap,
    ingByInternalId,
    inventoryByProduct,
    substituteIds,
  }: {
    ingMap: ReadonlyMap<IngredientShortcode, AvailabilityIngredient>;
    ingByInternalId: ReadonlyMap<IngredientId, AvailabilityIngredient>;
    inventoryByProduct: ReadonlyMap<string, Amount[]>;
    substituteIds: ReadonlySet<IngredientShortcode>;
  },
): void => {
  const hasOwnStock = (ing: AvailabilityIngredient) =>
    ing.product.some((p) =>
      (inventoryByProduct.get(p.id) ?? []).some((onHand) => onHand.value > 0),
    );
  const sourcingOf = (ingredientId: IngredientShortcode) => {
    const derived = ingMap.get(ingredientId);
    const source = derived?.derivedFromIngredientInternalId
      ? ingByInternalId.get(derived.derivedFromIngredientInternalId)
      : undefined;
    if (
      !derived ||
      !source ||
      derived.yieldFactor == null ||
      derived.yieldFactor <= 0 ||
      substituteIds.has(ingredientId) ||
      hasOwnStock(derived)
    ) {
      return undefined;
    }
    return {
      derived,
      source,
      yieldFactor: derived.yieldFactor,
      coProductPart:
        derived.derivedPart && derived.derivedPart !== "whole"
          ? derived.derivedPart
          : null,
    };
  };

  type Rewrite = {
    item?: WDerivedNeedItem;
    apply: (sourceAmount: Amount | null) => void;
  };
  const rewritesByChoice = new Map<string, Rewrite[]>();
  const conversions: Array<{ rewrite: Rewrite; item: WDerivedNeedItem }> = [];
  const queue = (key: string, rewrite: Rewrite) => {
    const siblings = rewritesByChoice.get(key);
    if (siblings) siblings.push(rewrite);
    else rewritesByChoice.set(key, [rewrite]);
    if (rewrite.item) conversions.push({ rewrite, item: rewrite.item });
  };
  for (const c of contributions) {
    // Additive measures share an authored path. Identical paths in two
    // meal occurrences remain independent.
    const choiceKey = JSON.stringify([c.lineIndex, c.linePath ?? ""]);
    // An exact product is used as it is, never made from its source.
    const sourcing = c.productId ? undefined : sourcingOf(c.ingredientId);
    if (sourcing) {
      const { derived, source, yieldFactor, coProductPart } = sourcing;
      queue(`${choiceKey}|primary|${derived.id}`, {
        item:
          c.amount == null
            ? undefined
            : {
                amount: toWAmount(c.amount),
                products: derived.product.map((product) =>
                  toWProductInput({
                    ...product,
                    measuredPrices: [],
                    averagePrices: undefined,
                  }),
                ),
                ...(c.densityQualifier
                  ? { density_qualifier: c.densityQualifier }
                  : {}),
                yield_factor: yieldFactor,
              },
        apply: (sourceAmount) => {
          c.ingredientId = source.id;
          c.name = source.name;
          c.amount = sourceAmount;
          if (sourceAmount) c.densityQualifier = null;
          c.coProductPart = coProductPart;
        },
      });
    }
    for (const opt of c.alternateOptions) {
      const altSourcing = sourcingOf(opt.ingredientId);
      if (!altSourcing) continue;
      const { derived, source, yieldFactor, coProductPart } = altSourcing;
      const effAmount = opt.amount ?? c.amount;
      queue(`${choiceKey}|option|${opt.optionIndex}|${derived.id}`, {
        item:
          effAmount == null
            ? undefined
            : {
                amount: toWAmount(effAmount),
                products: derived.product.map((product) =>
                  toWProductInput({
                    ...product,
                    measuredPrices: [],
                    averagePrices: undefined,
                  }),
                ),
                ...(c.densityQualifier
                  ? { density_qualifier: c.densityQualifier }
                  : {}),
                yield_factor: yieldFactor,
              },
        apply: (sourceAmount) => {
          opt.originalIngredientId = opt.ingredientId;
          opt.ingredientId = source.id;
          opt.name = source.name;
          opt.amount = sourceAmount;
          opt.coProductPart = coProductPart;
        },
      });
    }
  }
  const converted =
    conversions.length > 0
      ? convertDerivedNeeds({ items: conversions.map(({ item }) => item) })
          .source_amounts
      : [];
  const amounts = new Map<Rewrite, Amount>();
  for (const [index, { rewrite }] of conversions.entries()) {
    const sourceAmount = converted[index];
    if (sourceAmount) amounts.set(rewrite, fromWAmount(sourceAmount));
  }
  for (const siblings of rewritesByChoice.values()) {
    // Keep the full choice on the derived ingredient when any part cannot
    // convert. Splitting it across stock groups would permit partial swaps.
    if (siblings.some((rewrite) => rewrite.item && !amounts.has(rewrite)))
      continue;
    for (const rewrite of siblings) rewrite.apply(amounts.get(rewrite) ?? null);
  }
};

const buildRecipeAvailability = (
  recipe: Pick<CostingRecipeGraph, "id" | "name">,
  groups: readonly NeedGroup[],
  blocked: readonly BlockedSubRecipe[],
): RecipeAvailability => {
  const ingredients = groups.map(recipeIngredientAvailabilityForGroup);

  // A sub-recipe we couldn't expand becomes its own row, so the panel names
  // what's missing instead of quietly scoring the recipe as complete.
  const blockedRows: IngredientAvailability[] = blocked.map((b) => ({
    ingredientId: null,
    name: b.name,
    need: b.amount,
    basisUnit: null,
    needValue: null,
    haveValue: null,
    status: "subrecipe",
    usuallyOnHand: false,
    covered: false,
    availabilitySource: null,
    quantityIssues: [],
    via: b.via,
    blockedReason: b.reason,
    satisfiedByOptionIndex: null,
  }));

  const rows = [...ingredients, ...blockedRows];
  const resolvable = rows.filter((i) => i.status !== "subrecipe");
  const available = resolvable.filter((i) => i.covered);

  return {
    recipeId: recipe.id,
    recipeName: recipe.name,
    coverage:
      resolvable.length === 0 ? 1 : available.length / resolvable.length,
    totalIngredients: resolvable.length,
    availableIngredients: available.length,
    ingredients: rows,
    missing: resolvable.filter((i) => !i.covered).map((i) => i.name),
    unexpandedSubRecipes: blockedRows.length,
  };
};

/** One recipe's group for one ingredient in a batch availability call. */
export type BatchAvailabilityGroup = {
  ingredientId: IngredientShortcode;
  /** The recipe's line; every need in the group carries it. */
  lineIndex: number;
  group: WAvailabilityGroup;
};

/**
 * What makes two batch groups evaluate identically. A group's products, stock
 * and on-hand assumption are functions of its ingredient (and each
 * alternate's) within one batch, so the ingredient ids plus the needs decide
 * the verdict. `line_index` is left out: `evaluate_group` only echoes it into
 * `sources`, which is restored per recipe below.
 */
const batchGroupSignature = ({
  ingredientId,
  group,
}: BatchAvailabilityGroup): string => {
  const needs = (list: readonly WAvailabilityNeed[]) =>
    list.map(({ line_index: _lineIndex, ...need }) => need);
  return JSON.stringify([
    ingredientId,
    group.usually_on_hand,
    needs(group.needs),
    (group.alternates ?? []).map((alt) => [
      alt.ingredient_id,
      alt.option_index,
      alt.usually_on_hand,
      alt.needs ? needs(alt.needs) : null,
      alt.need_indices ?? null,
    ]),
    group.stock_scope ?? null,
  ]);
};

const withLineIndex = (
  result: WAvailabilityGroupResult,
  lineIndex: number,
): WAvailabilityGroupResult => ({
  ...result,
  sources: result.sources.map((source) => ({
    ...source,
    line_index: lineIndex,
  })),
  ...(result.alternate_splits
    ? {
        alternate_splits: result.alternate_splits.map((split) => ({
          ...split,
          result: withLineIndex(split.result, lineIndex),
        })),
      }
    : {}),
});

/**
 * Groups of one plan share a shelf only where they name the same product, which
 * takes an alternate or an exact choice. Without an overlap they stay
 * independent, and identical batch groups can still be evaluated once.
 */
export const withStockScope = (
  groups: readonly WAvailabilityGroup[],
  scope: string,
): WAvailabilityGroup[] => {
  const seen = new Set<string>();
  const overlaps = groups.some((group) => {
    const ids = new Set(
      [group, ...(group.alternates ?? [])].flatMap((source) =>
        source.products.map((p) => p.product.id),
      ),
    );
    const repeated = [...ids].some((id) => seen.has(id));
    for (const id of ids) seen.add(id);
    return repeated;
  });
  return groups.map((group) =>
    overlaps ? { ...group, stock_scope: scope } : group,
  );
};

/**
 * Evaluate a batch of independent recipe groups in one WASM call, keyed by
 * group key. Hundreds of candidates repeat the same staple needs ("1 tsp
 * salt"), and each group carries its products' full food and conversion
 * inputs, so identical groups are evaluated once and the verdict is
 * re-addressed to each recipe's key and line.
 *
 * Callers must build every group's products from one batch's ingredient and
 * inventory maps; that is what lets the signature stand in for them.
 */
export const evaluateBatchAvailabilityGroups = (
  groups: readonly BatchAvailabilityGroup[],
): Map<string, WAvailabilityGroupResult> => {
  const unique: WAvailabilityGroup[] = [];
  const canonicalBySignature = new Map<string, string>();
  const canonicalByKey = new Map<string, string>();
  for (const entry of groups) {
    const signature = batchGroupSignature(entry);
    const canonical = canonicalBySignature.get(signature);
    if (canonical) {
      canonicalByKey.set(entry.group.key, canonical);
    } else {
      canonicalBySignature.set(signature, entry.group.key);
      canonicalByKey.set(entry.group.key, entry.group.key);
      unique.push(entry.group);
    }
  }
  const evaluated = new Map(
    (unique.length ? evaluateAvailability({ groups: unique }).groups : []).map(
      (g) => [g.key, g] as const,
    ),
  );
  const out = new Map<string, WAvailabilityGroupResult>();
  for (const { lineIndex, group } of groups) {
    const canonical = canonicalByKey.get(group.key);
    const result = canonical ? evaluated.get(canonical) : undefined;
    if (!result)
      throw new Error(`Missing availability result for group ${group.key}`);
    out.set(
      group.key,
      canonical === group.key
        ? result
        : { ...withLineIndex(result, lineIndex), key: group.key },
    );
  }
  return out;
};

export class AvailabilityService {
  constructor(
    private db: Database,
    private usdaClient: USDAClient,
  ) {}

  /**
   * `pricing` loads each product's selected price, which only shortfall
   * costing reads; availability verdicts convert through non-price edges.
   */
  private async loadExpandedInputs(
    lines: readonly PlannedLine[],
    {
      pricing,
      resolvedRecipeIds,
    }: { pricing: boolean; resolvedRecipeIds?: RecipeId[] },
  ): Promise<ExpandedInputs> {
    const empty: ExpandedInputs = {
      contributions: [],
      blocked: [],
      decisionNodes: [],
      rootsByShortcode: new Map(),
      ingMap: new Map(),
      inventoryByProduct: new Map(),
    };
    if (lines.length === 0) return empty;

    const recipeIds =
      resolvedRecipeIds ??
      (await resolveAllPresent(
        this.db,
        "recipe",
        uniq(lines.map((line) => line.recipeId)),
      ));
    const roots = await getRecipesForCosting(this.db, recipeIds);
    const rootsByShortcode = new Map(roots.map((r) => [r.id, r]));
    if (roots.length === 0) return empty;

    // Sub-recipe bodies aren't on the parent (a `recipe` row carries only a
    // pointer + metadata), so the closure has to be fetched before expansion.
    const closure = await getSubRecipeClosure(this.db, roots);

    const expanded = expandRecipeNeeds({
      // Only lines whose recipe actually loaded: a deleted recipe is skipped
      // here rather than erroring, matching the previous behavior.
      lines: lines.flatMap((line, lineIndex) =>
        rootsByShortcode.has(line.recipeId)
          ? [
              {
                recipe_id: line.recipeId,
                scale: line.scale,
                line_index: lineIndex,
                ...(line.decisions
                  ? { decisions: toWRecipeDecisions(line.decisions) }
                  : {}),
              },
            ]
          : [],
      ),
      recipes: [...roots, ...Object.values(closure)].map(toWNeedsRecipe),
    });

    const contributions: NeedContribution[] = expanded.needs.map((n) => ({
      ingredientId: parseShortcodeFor("ingredient", n.ingredient_id),
      name: n.name,
      amount: n.amount ? fromWAmount(n.amount) : null,
      lineIndex: n.line_index,
      linePath: n.line_path,
      alternateOnly: n.alternate_only ?? false,
      via: toVia(n.via),
      optional: n.optional ?? false,
      usage: n.usage ?? null,
      densityQualifier: n.density_qualifier ?? null,
      coProductPart: null,
      productId: productShortcode.safeParse(n.product_id).data ?? null,
      alternateOptions: (n.alternate_options ?? []).flatMap((opt) => {
        const parsed = ingredientShortcode.safeParse(opt.ingredient_id);
        return parsed.success
          ? [
              {
                optionIndex: opt.option_index,
                ingredientId: parsed.data,
                name: opt.name,
                amount: opt.amount ? fromWAmount(opt.amount) : null,
                coProductPart: null,
              },
            ]
          : [];
      }),
    }));

    const blocked: BlockedSubRecipe[] = expanded.blocked.map((b) => ({
      recipeId: parseShortcodeFor("recipe", b.recipe_id),
      name: b.name,
      reason: b.reason,
      amount: b.amount ? fromWAmount(b.amount) : null,
      via: toVia(b.via),
      lineIndex: b.line_index,
    }));

    const decisionNodes: DecisionNode[] = (expanded.decision_nodes ?? []).map(
      (node) => ({
        lineIndex: node.line_index,
        linePath: node.line_path,
        lineId: node.line_id,
        via: toVia(node.via),
        name: node.name,
        optional: node.optional,
        excluded: node.excluded,
        subRecipeId: node.sub_recipe_id
          ? parseShortcodeFor("recipe", node.sub_recipe_id)
          : null,
        subRecipeMode: node.sub_recipe_mode,
        activeOptionIndex: node.active_option_index ?? null,
        decisionSource: node.decision_source,
        options: node.options.map((opt) => ({
          optionIndex: opt.option_index ?? null,
          kind: opt.kind,
          targetId: opt.target_id,
          name: opt.name,
          amount: opt.amount ? fromWAmount(opt.amount) : null,
          modifier: opt.modifier ?? null,
          isRecipeDefault: opt.is_recipe_default ?? false,
        })),
      }),
    );

    if (contributions.length === 0) {
      return {
        contributions,
        blocked,
        decisionNodes,
        rootsByShortcode,
        ingMap: new Map(),
        inventoryByProduct: new Map(),
      };
    }

    // Load each distinct primary + alternate + decision-substitute ingredient
    // (food-enriched, for density mappings) beside one inventory read across
    // all their products.
    const substituteIdSet = new Set(
      lines.flatMap((line) => collectDecisionSubstituteIds(line.decisions)),
    );
    const distinctIngredientIds = uniq([
      ...contributions.map((c) => c.ingredientId),
      ...contributions.flatMap((c) =>
        c.alternateOptions.map((opt) => opt.ingredientId),
      ),
      ...substituteIdSet,
    ]);
    const ingredientIds = await resolveAllPresent(
      this.db,
      "ingredient",
      distinctIngredientIds,
    );
    const [initialIngredientEntries, initialInventory] = await Promise.all([
      getIngredientAvailabilityInputs(this.db, this.usdaClient, ingredientIds, {
        pricing,
      }),
      getInventoryForIngredients(this.db, ingredientIds),
    ]);
    const loadedInternalIds = new Set<IngredientId>(ingredientIds);
    const derivedSourceInternalIds = uniq(
      initialIngredientEntries.flatMap((ing) =>
        ing.derivedFromIngredientInternalId &&
        !loadedInternalIds.has(ing.derivedFromIngredientInternalId)
          ? [ing.derivedFromIngredientInternalId]
          : [],
      ),
    );
    const [derivedSourceEntries, derivedSourceInventory] =
      derivedSourceInternalIds.length > 0
        ? await Promise.all([
            getIngredientAvailabilityInputs(
              this.db,
              this.usdaClient,
              derivedSourceInternalIds,
              { pricing },
            ),
            getInventoryForIngredients(this.db, derivedSourceInternalIds),
          ])
        : [[], []];
    const allIngredientEntries = [
      ...initialIngredientEntries,
      ...derivedSourceEntries,
    ];
    const ingMap = new Map<IngredientShortcode, AvailabilityIngredient>(
      allIngredientEntries.map((ing) => [ing.id, ing]),
    );
    const ingByInternalId = new Map<IngredientId, AvailabilityIngredient>(
      allIngredientEntries.map((ing) => [ing.internalId, ing]),
    );

    // For ad-hoc decision substitutes that didn't carry a name into WASM,
    // prefer the loaded ingredient's canonical name.
    if (substituteIdSet.size > 0) {
      for (const c of contributions) {
        if (substituteIdSet.has(c.ingredientId)) {
          const loaded = ingMap.get(c.ingredientId);
          if (loaded) c.name = loaded.name;
        }
      }
    }

    const inventory = [...initialInventory, ...derivedSourceInventory];
    const inventoryByProduct = new Map<string, Amount[]>();
    for (const { productId, amount } of inventory) {
      const list = inventoryByProduct.get(productId);
      if (list) list.push(amount);
      else inventoryByProduct.set(productId, [amount]);
    }

    rewriteDerivedNeedsOntoSources(contributions, {
      ingMap,
      ingByInternalId,
      inventoryByProduct,
      substituteIds: substituteIdSet,
    });

    return {
      contributions,
      blocked,
      decisionNodes,
      rootsByShortcode,
      ingMap,
      inventoryByProduct,
    };
  }

  /**
   * The shared core: planned lines → per-ingredient needs reconciled against
   * inventory, plus the sub-recipes that couldn't be expanded.
   *
   * Inventory is counted ONCE per ingredient. Summing per-line availability
   * would multiply on-hand by the number of recipes using it — the load-bearing
   * reason a shopping list isn't a sum of per-recipe availability calls, and
   * equally the reason a single recipe listing flour twice can't score each
   * mention against the whole shelf.
   */
  private async evaluateNeeds(
    lines: PlannedLine[],
    resolvedRecipeIds?: RecipeId[],
  ): Promise<EvaluatedNeeds> {
    const {
      contributions,
      blocked,
      decisionNodes,
      rootsByShortcode,
      ingMap,
      inventoryByProduct,
    } = await this.loadExpandedInputs(lines, {
      pricing: true,
      resolvedRecipeIds,
    });
    if (contributions.length === 0) {
      return {
        groups: [],
        blocked,
        decisionNodes,
        rootsByShortcode,
      };
    }

    // Group by ingredient (and exact product), preserving first-appearance order.
    const byGroup = new Map<
      string,
      [NeedContribution, ...NeedContribution[]]
    >();
    for (const c of contributions) {
      const key = needGroupKey(c);
      const list = byGroup.get(key);
      if (list) list.push(c);
      else byGroup.set(key, [c]);
    }

    const evaluable = Array.from(byGroup, ([key, all]) => ({
      key,
      ingredientId: all[0].ingredientId,
      all,
      withAmount: all.filter(
        (c): c is AmountedContribution => c.amount != null,
      ),
    }));

    const groupsInput = withStockScope(
      evaluable
        .filter((g) => g.withAmount.length > 0)
        .map((g) =>
          buildAvailabilityGroupInput(
            g.key,
            g.ingredientId,
            g.withAmount,
            ingMap,
            inventoryByProduct,
          ),
        ),
      "plan",
    );

    const byKey = new Map(
      (groupsInput.length
        ? evaluateAvailability({ groups: groupsInput }).groups
        : []
      ).map((g) => [g.key, g] as const),
    );

    return {
      groups: evaluable.flatMap(({ key, ingredientId, all, withAmount }) =>
        needGroupsFor(
          key,
          ingredientId,
          all,
          withAmount,
          byKey.get(key),
          ingMap,
        ),
      ),
      blocked,
      decisionNodes,
      rootsByShortcode,
    };
  }

  /**
   * Evaluate independent 1x availability for many candidate recipes in O(1)
   * database queries instead of N per-recipe round trips. Each recipe is still
   * scored independently against the full on-hand shelf, matching
   * `getRecipeAvailability` per recipe.
   */
  async getRecipesAvailability(
    recipeShortcodes: readonly RecipeShortcode[],
  ): Promise<RecipeAvailability[]> {
    if (recipeShortcodes.length === 0) return [];
    const {
      contributions,
      blocked,
      rootsByShortcode,
      ingMap,
      inventoryByProduct,
    } = await this.loadExpandedInputs(
      recipeShortcodes.map((recipeId) => ({ recipeId, scale: 1 })),
      { pricing: false },
    );

    const contributionsByLine = new Map<
      number,
      Map<IngredientShortcode, NeedContribution[]>
    >();
    for (const c of contributions) {
      let byIngredient = contributionsByLine.get(c.lineIndex);
      if (!byIngredient) {
        byIngredient = new Map();
        contributionsByLine.set(c.lineIndex, byIngredient);
      }
      const list = byIngredient.get(c.ingredientId);
      if (list) list.push(c);
      else byIngredient.set(c.ingredientId, [c]);
    }

    const blockedByLine = new Map<number, BlockedSubRecipe[]>();
    for (const b of blocked) {
      const list = blockedByLine.get(b.lineIndex);
      if (list) list.push(b);
      else blockedByLine.set(b.lineIndex, [b]);
    }

    const evaluableByLine = new Map<
      number,
      Array<{
        key: string;
        ingredientId: IngredientShortcode;
        all: NeedContribution[];
        withAmount: AmountedContribution[];
      }>
    >();
    const productInputs: ProductInputCache = new Map();
    const batchGroups: BatchAvailabilityGroup[] = [];
    for (const [lineIndex, byIngredient] of contributionsByLine) {
      const entries = Array.from(byIngredient.entries()).map(
        ([ingredientId, all]) => {
          const withAmount = all.filter(
            (c): c is AmountedContribution => c.amount != null,
          );
          const key = `${lineIndex}:${ingredientId}`;
          return { key, ingredientId, all, withAmount };
        },
      );
      const amounted = entries.filter((entry) => entry.withAmount.length > 0);
      const lineGroups = withStockScope(
        amounted.map((entry) =>
          buildAvailabilityGroupInput(
            entry.key,
            entry.ingredientId,
            entry.withAmount,
            ingMap,
            inventoryByProduct,
            productInputs,
          ),
        ),
        String(lineIndex),
      );
      for (const [index, group] of lineGroups.entries()) {
        batchGroups.push({
          ingredientId: amounted[index]!.ingredientId,
          lineIndex,
          group,
        });
      }
      evaluableByLine.set(lineIndex, entries);
    }

    const byKey = evaluateBatchAvailabilityGroups(batchGroups);

    const results: RecipeAvailability[] = [];
    for (const [lineIndex, shortcode] of recipeShortcodes.entries()) {
      const recipe = rootsByShortcode.get(shortcode);
      if (!recipe) continue;
      const groups = (evaluableByLine.get(lineIndex) ?? []).flatMap(
        ({ key, ingredientId, all, withAmount }) =>
          needGroupsFor(
            key,
            ingredientId,
            all,
            withAmount,
            byKey.get(key),
            ingMap,
          ),
      );
      results.push(
        buildRecipeAvailability(
          recipe,
          groups,
          blockedByLine.get(lineIndex) ?? [],
        ),
      );
    }
    return results;
  }

  async getRecipeAvailability(
    recipeShortcode: RecipeShortcode,
    resolvedId?: RecipeId,
    decisions?: RecipeDecisions,
    scale = 1,
  ): Promise<RecipeAvailability> {
    // Resolve first so a missing recipe 404s rather than returning an empty
    // availability that reads as "nothing needed".
    const id =
      resolvedId ?? (await resolveOrThrow(this.db, "recipe", recipeShortcode));
    const { groups, blocked, rootsByShortcode } = await this.evaluateNeeds(
      [{ recipeId: recipeShortcode, scale, decisions }],
      [id],
    );
    const recipe = rootsByShortcode.get(recipeShortcode);
    if (!recipe) {
      throw createAppError(
        "RECIPE_NOT_FOUND",
        `Recipe ${recipeShortcode} not found`,
      );
    }

    return buildRecipeAvailability(recipe, groups, blocked);
  }

  /**
   * Aggregate ingredient needs across many planned recipes (the meal-planning
   * shopping list). Each line is a recipe to make at a scale; needs are scaled
   * and summed per ingredient, sub-recipes expanded by yield.
   *
   * Stock is allocated to the needs in the order of `lines`, so a plan passes
   * them in meal order.
   *
   * `sources[].lineIndex` indexes back into `lines`, so the caller can
   * attribute each contribution to its meal/recipe; `sources[].via` names the
   * sub-recipe chain it came through.
   */
  async getAggregatedNeeds(lines: PlannedLine[]): Promise<{
    needs: AggregatedNeed[];
    unexpanded: BlockedSubRecipe[];
    decisionNodes: DecisionNode[];
  }> {
    const { groups, blocked, decisionNodes } = await this.evaluateNeeds(lines);

    const needs = groups.flatMap((group) => aggregatedNeedForGroup(group));

    return { needs, unexpanded: blocked, decisionNodes };
  }
}
