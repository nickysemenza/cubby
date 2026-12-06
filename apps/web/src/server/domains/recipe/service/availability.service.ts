import type {
  WAvailabilityAlternate,
  WAvailabilityGroup,
  WAvailabilityGroupResult,
  WNeedsRecipe,
} from "@cubby/recipebridge";
import type {
  AggregatedNeed,
  BlockedSubRecipe,
  IngredientAvailability,
  NeedVia,
  QuantityIssue,
  RecipeAvailability,
} from "@cubby/schemas/availability";
import type { Amount } from "@cubby/schemas/codec";
import type { RecipeId } from "@cubby/schemas/identifiers";
import {
  type IngredientId,
  ingredientShortcode,
  type IngredientShortcode,
  type ProductId,
  type ProductShortcode,
  parseEntityId,
  parseShortcodeFor,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RawIngredientWithFoodLean as IngredientWithFoodLeanOut } from "@cubby/schemas/ingredient-raw-read";
import type { RawRecipeGraph as RecipeGraphOut } from "@cubby/schemas/recipe-raw-read";
import type {
  DensityQualifier,
  IngredientUsage,
} from "@cubby/schemas/recipe-shared";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { uniq } from "es-toolkit";

import {
  convertAmountToPrice,
  evaluateAvailability,
  expandRecipeNeeds,
  fromWAmount,
  toWAmount,
  toWProductInput,
} from "~/lib/recipe-costing";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { getIngredientsByIDs } from "~/server/domains/ingredient/repo/ingredient-with-food";
import { getInventoryForProducts } from "~/server/domains/inventory/repo/crud";
import {
  getRecipesByIDs,
  getSubRecipeClosure,
} from "~/server/domains/recipe/repo/crud";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllPresent,
  resolveLiveShortcodes,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

const resolveProductIds = async (
  db: Database,
  shortcodes: ProductShortcode[],
): Promise<{
  ids: ProductId[];
  shortcodeById: Map<ProductId, ProductShortcode>;
}> => {
  const resolved = await resolveLiveShortcodes(db, shortcodes, "product");
  const ids = shortcodes.flatMap((shortcode) => {
    const id = resolved.get(shortcode);
    return id ? [parseEntityId("product", id)] : [];
  });
  return {
    ids,
    shortcodeById: new Map(
      shortcodes.flatMap((shortcode) => {
        const id = resolved.get(shortcode);
        return id ? [[parseEntityId("product", id), shortcode] as const] : [];
      }),
    ),
  };
};

const resolveIngredientIds = async (
  db: Database,
  shortcodes: IngredientShortcode[],
): Promise<IngredientId[]> => resolveAllPresent(db, "ingredient", shortcodes);

/** One planned recipe to make, at a scale. */
export type PlannedLine = { recipeId: RecipeShortcode; scale: number };

/** One ingredient need produced by one planned line. */
type NeedContribution = {
  ingredientId: IngredientShortcode;
  name: string;
  /** `null` for an amount-less line ("salt, to taste"). */
  amount: Amount | null;
  lineIndex: number;
  via: NeedVia[];
  optional: boolean;
  usage: IngredientUsage | null;
  densityQualifier: DensityQualifier | null;
  optionIngredientIds: IngredientShortcode[];
};

/** A contribution the evaluator can actually score. */
type AmountedContribution = NeedContribution & { amount: Amount };

type NeedGroup = {
  ingredientId: IngredientShortcode;
  name: string;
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
};

type EvaluatedNeeds = {
  /** One entry per distinct ingredient, in first-appearance order. */
  groups: NeedGroup[];
  blocked: BlockedSubRecipe[];
  rootsByShortcode: Map<RecipeShortcode, RecipeGraphOut>;
  /**
   * Per ingredient, the money-reaching unit mappings of EVERY product that
   * carries a price (one mapping set per priced product). Shortfall costing
   * evaluates each product and picks the cheapest — matching `costing/engine.rs`.
   */
  pricedMappings: Map<IngredientShortcode, UnitMapping[][]>;
};

export const estimateIngredientShortfallCost = (
  pricedMappings: ReadonlyMap<IngredientShortcode, UnitMapping[][]>,
  ingredientId: IngredientShortcode | null,
  basisUnit: string | null,
  shortfall: number | null,
): number | null => {
  if (ingredientId == null || basisUnit == null) return null;
  if (shortfall == null || shortfall <= 0) return null;
  const candidateMappingSets = pricedMappings.get(ingredientId);
  if (!candidateMappingSets || candidateMappingSets.length === 0) return null;
  let cheapest: number | null = null;
  for (const mappings of candidateMappingSets) {
    const priced = convertAmountToPrice(
      { value: shortfall, unit: basisUnit },
      mappings,
    );
    if (!priced.isOk()) continue;
    const cost = priced.value.value;
    if (!Number.isFinite(cost)) continue;
    if (cheapest === null || cost < cheapest) cheapest = cost;
  }
  return cheapest;
};

const aggregatedNeedSources = (group: NeedGroup): AggregatedNeed["sources"] => {
  let amountedIndex = 0;
  return group.contributions.map((contribution) => {
    const source = contribution.amount
      ? group.result?.sources[amountedIndex++]
      : undefined;
    return {
      lineIndex: contribution.lineIndex,
      needValue: source?.need_value ?? null,
      amount: contribution.amount,
      via: contribution.via,
    };
  });
};

const availabilityFieldsForGroup = (group: NeedGroup) => {
  const quantityIssues: QuantityIssue[] = [
    ...(group.contributions.some((c) => c.amount == null)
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

const aggregatedNeedForGroup = (
  group: NeedGroup,
  pricedMappings: ReadonlyMap<IngredientShortcode, UnitMapping[][]>,
): AggregatedNeed[] => {
  // Preserve an amount-less ingredient in the result: it cannot produce a
  // numeric purchase quantity, but hiding it would falsely make the list look
  // complete.
  if (group.contributions.length === 0) return [];
  const first = group.contributions[0];
  const basisUnit = group.result?.basis_unit ?? first?.amount?.unit ?? null;
  const availability = availabilityFieldsForGroup(group);
  return [
    {
      ingredientId: group.ingredientId,
      name: group.name,
      basisUnit,
      needValue: availability.quantityIssues.includes("missingAmount")
        ? null
        : (group.result?.need_value ?? null),
      haveValue: group.result?.have_value ?? null,
      status: group.result?.status ?? "missing",
      ...availability,
      // This remains the recorded-stock verdict for the known contributions;
      // `quantityIssues` prevents callers from presenting it as a complete
      // purchase requirement.
      shortfall: group.result?.shortfall ?? null,
      // No unit path from the basis unit to money is unknown, not zero;
      // zero would silently understate the trip total.
      estimatedCost: estimateIngredientShortfallCost(
        pricedMappings,
        group.ingredientId,
        basisUnit,
        availability.quantityIssues.length > 0
          ? null
          : (group.result?.shortfall ?? null),
      ),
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
  const first = group.contributions[0];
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
    };
  }
  return {
    ingredientId: group.ingredientId,
    name: group.name,
    need: group.contributions.length === 1 ? first.amount : null,
    basisUnit: group.result?.basis_unit ?? first.amount?.unit ?? null,
    needValue: availability.quantityIssues.includes("missingAmount")
      ? null
      : (group.result?.need_value ?? null),
    haveValue: group.result?.have_value ?? null,
    status: group.result?.status ?? "missing",
    ...availability,
    via: first.via,
    blockedReason: null,
  };
};

const toWNeedsRecipe = (recipe: RecipeGraphOut): WNeedsRecipe => ({
  id: recipe.id,
  name: recipe.name,
  recipe_yield: recipe.yield ? toWAmount(recipe.yield) : null,
  ...(recipe.yield?.equivalents && recipe.yield.equivalents.length > 0
    ? { recipe_yield_equivalents: recipe.yield.equivalents.map(toWAmount) }
    : {}),
  rows: recipe.sections.flatMap((section) =>
    section.ingredients.map((si) => {
      const optionIngredientIds = (si.options ?? []).flatMap((opt) =>
        opt.type === "ingredient" ? [opt.ingredient.id] : [],
      );
      return {
        kind:
          si.type === "recipe" ? ("recipe" as const) : ("ingredient" as const),
        target_id: si.type === "recipe" ? si.recipe.id : si.ingredient.id,
        name: getRecipeIngredientName(si),
        amounts: si.amounts.map(toWAmount),
        ...(si.quantity ? { quantity: si.quantity } : {}),
        optional: si.optional ?? false,
        ...(si.usage ? { usage: si.usage } : {}),
        ...(si.densityQualifier
          ? { density_qualifier: si.densityQualifier }
          : {}),
        ...(optionIngredientIds.length > 0
          ? { alternate_ingredient_ids: optionIngredientIds }
          : {}),
      };
    }),
  ),
});

const toVia = (via: { recipe_id: string; name: string }[]): NeedVia[] =>
  via.map((v) => ({
    recipeId: parseShortcodeFor("recipe", v.recipe_id),
    name: v.name,
  }));

// Output types live in @cubby/schemas/availability (single source of
// truth, shared with the suggestions router's .output()).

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
export class AvailabilityService {
  constructor(
    private db: Database,
    private usdaClient: USDAClient,
  ) {}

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
  private async evaluateNeeds(lines: PlannedLine[]): Promise<EvaluatedNeeds> {
    const empty: EvaluatedNeeds = {
      groups: [],
      blocked: [],
      rootsByShortcode: new Map(),
      pricedMappings: new Map(),
    };
    if (lines.length === 0) return empty;

    const distinctRecipeIds = uniq(lines.map((l) => l.recipeId));
    const roots = await getRecipesByIDs(
      this.db,
      await resolveAllPresent(this.db, "recipe", distinctRecipeIds),
    );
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
              },
            ]
          : [],
      ),
      recipes: [...roots, ...Object.values(closure)].map(toWNeedsRecipe),
    });

    const parseOptionalIngredientShortcodes = (
      rawIds: readonly string[] | undefined,
    ): IngredientShortcode[] =>
      (rawIds ?? []).flatMap((rawId) => {
        const parsed = ingredientShortcode.safeParse(rawId);
        return parsed.success ? [parsed.data] : [];
      });

    const contributions: NeedContribution[] = expanded.needs.map((n) => ({
      ingredientId: parseShortcodeFor("ingredient", n.ingredient_id),
      name: n.name,
      amount: n.amount ? fromWAmount(n.amount) : null,
      lineIndex: n.line_index,
      via: toVia(n.via),
      optional: n.optional ?? false,
      usage: n.usage ?? null,
      densityQualifier: n.density_qualifier ?? null,
      optionIngredientIds: parseOptionalIngredientShortcodes(
        n.alternate_ingredient_ids,
      ),
    }));

    const blocked: BlockedSubRecipe[] = expanded.blocked.map((b) => ({
      recipeId: parseShortcodeFor("recipe", b.recipe_id),
      name: b.name,
      reason: b.reason,
      amount: b.amount ? fromWAmount(b.amount) : null,
      via: toVia(b.via),
      lineIndex: b.line_index,
    }));

    if (contributions.length === 0) {
      return {
        groups: [],
        blocked,
        rootsByShortcode,
        pricedMappings: new Map<IngredientShortcode, UnitMapping[][]>(),
      };
    }

    // Load each distinct primary + alternate ingredient (food-enriched, for
    // density mappings) + one batched inventory read across all their products.
    const distinctIngredientIds = uniq([
      ...contributions.map((c) => c.ingredientId),
      ...contributions.flatMap((c) => c.optionIngredientIds),
    ]);
    const ingredientEntries = await getIngredientsByIDs(
      this.db,
      this.usdaClient,
      await resolveIngredientIds(this.db, distinctIngredientIds),
    );
    const ingMap = new Map<IngredientShortcode, IngredientWithFoodLeanOut>(
      ingredientEntries.map((ing) => [ing.id, ing]),
    );
    const productIds = uniq(
      ingredientEntries.flatMap((ing) => ing.product.map((p) => p.id)),
    );
    const resolvedProducts = await resolveProductIds(this.db, productIds);
    const inventory = await getInventoryForProducts(
      this.db,
      resolvedProducts.ids,
    );
    const inventoryByProduct = new Map<string, Amount[]>();
    for (const { productId, amount } of inventory) {
      const publicId = resolvedProducts.shortcodeById.get(productId);
      if (!publicId) continue;
      const list = inventoryByProduct.get(publicId);
      if (list) list.push(amount);
      else inventoryByProduct.set(publicId, [amount]);
    }

    // Group by ingredient, preserving first-appearance order.
    const byIngredient = new Map<IngredientShortcode, NeedContribution[]>();
    for (const c of contributions) {
      const list = byIngredient.get(c.ingredientId);
      if (list) list.push(c);
      else byIngredient.set(c.ingredientId, [c]);
    }

    const evaluable = Array.from(byIngredient.entries()).map(
      ([ingredientId, all]) => ({
        ingredientId,
        all,
        withAmount: all.filter(
          (c): c is AmountedContribution => c.amount != null,
        ),
      }),
    );

    /**
     * Per ingredient, the synthesized unit mappings of EVERY product carrying
     * an effective price — shortfall costing evaluates all of them and picks
     * the cheapest, aligning with `costing/engine.rs`.
     */
    const pricedMappings = new Map<IngredientShortcode, UnitMapping[][]>();
    for (const [ingredientId, entry] of ingMap) {
      const mappingSets: UnitMapping[][] = [];
      for (const product of entry.product) {
        if (product.pricing.effectivePrice == null) continue;
        mappingSets.push(
          getAllUnitMappingsFromProduct({
            ...product,
            price: product.pricing.effectivePrice,
          }),
        );
      }
      if (mappingSets.length > 0) {
        pricedMappings.set(ingredientId, mappingSets);
      }
    }

    const groupsInput: WAvailabilityGroup[] = evaluable
      .filter((g) => g.withAmount.length > 0)
      .map((g) => {
        const alternateIds = uniq(
          g.withAmount.flatMap((c) => c.optionIngredientIds),
        ).filter((altId) => altId !== g.ingredientId);
        const alternates: WAvailabilityAlternate[] = alternateIds.flatMap(
          (altId) => {
            const altEntry = ingMap.get(altId);
            if (!altEntry) return [];
            return [
              {
                ingredient_id: altId,
                usually_on_hand: altEntry.usuallyOnHand,
                products: altEntry.product.map((p) => ({
                  product: toWProductInput(p),
                  on_hand: (inventoryByProduct.get(p.id) ?? []).map(toWAmount),
                })),
              },
            ];
          },
        );
        return {
          key: g.ingredientId,
          usually_on_hand: ingMap.get(g.ingredientId)?.usuallyOnHand ?? false,
          needs: g.withAmount.map((c) => ({
            amount: toWAmount(c.amount),
            line_index: c.lineIndex,
            optional: c.optional,
            ...(c.usage ? { usage: c.usage } : {}),
            ...(c.densityQualifier
              ? { density_qualifier: c.densityQualifier }
              : {}),
          })),
          products: (ingMap.get(g.ingredientId)?.product ?? []).map((p) => ({
            product: toWProductInput(p),
            on_hand: (inventoryByProduct.get(p.id) ?? []).map(toWAmount),
          })),
          ...(alternates.length > 0 ? { alternates } : {}),
        };
      });

    const byKey = new Map(
      (groupsInput.length
        ? evaluateAvailability({ groups: groupsInput }).groups
        : []
      ).map((g) => [g.key, g] as const),
    );

    return {
      groups: evaluable.map(({ ingredientId, all, withAmount }) => ({
        ingredientId,
        name: all[0]?.name ?? "",
        usuallyOnHand: ingMap.get(ingredientId)?.usuallyOnHand ?? false,
        contributions: all,
        amountedContributions: withAmount,
        result: byKey.get(ingredientId),
      })),
      blocked,
      rootsByShortcode,
      pricedMappings,
    };
  }

  async getRecipeAvailability(
    recipeShortcode: RecipeShortcode,
    resolvedId?: RecipeId,
  ): Promise<RecipeAvailability> {
    // Resolve first so a missing recipe 404s rather than returning an empty
    // availability that reads as "nothing needed".
    if (!resolvedId) await resolveOrThrow(this.db, "recipe", recipeShortcode);
    const { groups, blocked, rootsByShortcode } = await this.evaluateNeeds([
      { recipeId: recipeShortcode, scale: 1 },
    ]);
    const recipe = rootsByShortcode.get(recipeShortcode);
    if (!recipe) {
      throw createAppError(
        "RECIPE_NOT_FOUND",
        `Recipe ${recipeShortcode} not found`,
      );
    }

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
  }

  /**
   * Aggregate ingredient needs across many planned recipes (the meal-planning
   * shopping list). Each line is a recipe to make at a scale; needs are scaled
   * and summed per ingredient, sub-recipes expanded by yield.
   *
   * `sources[].lineIndex` indexes back into `lines`, so the caller can
   * attribute each contribution to its meal/recipe; `sources[].via` names the
   * sub-recipe chain it came through.
   */
  async getAggregatedNeeds(lines: PlannedLine[]): Promise<{
    needs: AggregatedNeed[];
    unexpanded: BlockedSubRecipe[];
  }> {
    const { groups, blocked, pricedMappings } = await this.evaluateNeeds(lines);

    /**
     * What the shortfall would cost, using the first product that can actually
     * price it.
     *
     * `unitMappings` alone can't reach money — the product's price is a
     * separate field — so this goes through `getAllUnitMappingsFromProduct`,
     * the same synthesis the costing engine uses, which adds the price edge.
     * Returns null rather than 0 whenever any step is unknown: a zero would sum
     * into the trip total and understate it.
     */
    const needs = groups.flatMap((group) =>
      aggregatedNeedForGroup(group, pricedMappings),
    );

    return { needs, unexpanded: blocked };
  }
}
