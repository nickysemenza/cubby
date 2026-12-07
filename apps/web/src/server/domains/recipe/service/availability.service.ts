import type {
  WAvailabilityAlternate,
  WAvailabilityGroup,
  WAvailabilityGroupResult,
  WAvailabilityNeed,
  WDerivedNeedItem,
  WNeedsRecipe,
} from "@cubby/recipebridge";
import type {
  AggregatedNeed,
  BlockedSubRecipe,
  DecisionNode,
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
  parseShortcodeFor,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RawRecipeGraph as RecipeGraphOut } from "@cubby/schemas/recipe-raw-read";
import type {
  DensityQualifier,
  IngredientUsage,
  RecipeDecisions,
} from "@cubby/schemas/recipe-shared";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { uniq } from "es-toolkit";

import {
  convertAmountToPrice,
  convertDerivedNeeds,
  evaluateAvailability,
  expandRecipeNeeds,
  fromWAmount,
  toWAmount,
  toWLineOption,
  toWProductInput,
} from "~/lib/recipe-costing";
import {
  collectDecisionSubstituteIds,
  toWRecipeDecisions,
} from "~/lib/recipe-decisions";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import {
  type AvailabilityIngredient,
  getIngredientAvailabilityInputs,
} from "~/server/domains/ingredient/repo/ingredient-with-food";
import { getInventoryForIngredients } from "~/server/domains/inventory/repo/crud";
import {
  getRecipesByIDs,
  getSubRecipeClosure,
} from "~/server/domains/recipe/repo/crud";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllPresent,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

const resolveIngredientIds = async (
  db: Database,
  shortcodes: IngredientShortcode[],
): Promise<IngredientId[]> => resolveAllPresent(db, "ingredient", shortcodes);

/** One planned recipe to make, at a scale, with optional cook/plan decisions. */
export type PlannedLine = {
  recipeId: RecipeShortcode;
  scale: number;
  decisions?: RecipeDecisions;
};

type NeedAlternateOption = {
  optionIndex: number;
  ingredientId: IngredientShortcode;
  name: string;
  amount: Amount | null;
};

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
  alternateOptions: NeedAlternateOption[];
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
  decisionNodes: DecisionNode[];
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
      satisfiedByOptionIndex: group.result?.satisfied_by_option_index ?? null,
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
      satisfiedByOptionIndex: null,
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
    satisfiedByOptionIndex: group.result?.satisfied_by_option_index ?? null,
  };
};

const toWNeedsRecipe = (recipe: RecipeGraphOut): WNeedsRecipe => ({
  id: recipe.id,
  name: recipe.name,
  recipe_yield: recipe.yield ? toWAmount(recipe.yield) : null,
  ...(recipe.yield?.equivalents && recipe.yield.equivalents.length > 0
    ? { recipe_yield_equivalents: recipe.yield.equivalents.map(toWAmount) }
    : {}),
  ...(recipe.defaultSubstituteIngredientId
    ? {
        default_substitute_ingredient_id: recipe.defaultSubstituteIngredientId,
      }
    : {}),
  ...(recipe.defaultSubstituteIngredientName
    ? {
        default_substitute_ingredient_name:
          recipe.defaultSubstituteIngredientName,
      }
    : {}),
  rows: recipe.sections.flatMap((section) =>
    section.ingredients.map((si) => {
      const options = (si.options ?? []).map(toWLineOption);
      return {
        id: si.id,
        kind:
          si.type === "recipe" ? ("recipe" as const) : ("ingredient" as const),
        target_id: si.type === "recipe" ? si.recipe.id : si.ingredient.id,
        name: getRecipeIngredientName(si),
        amounts: si.amounts.map(toWAmount),
        ...(si.quantity ? { quantity: si.quantity } : {}),
        ...(si.modifier != null ? { modifier: si.modifier } : {}),
        optional: si.optional ?? false,
        ...(si.usage ? { usage: si.usage } : {}),
        ...(si.densityQualifier
          ? { density_qualifier: si.densityQualifier }
          : {}),
        ...(options.length > 0 ? { options } : {}),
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
type ExpandedInputs = {
  contributions: NeedContribution[];
  blocked: BlockedSubRecipe[];
  decisionNodes: DecisionNode[];
  rootsByShortcode: Map<RecipeShortcode, RecipeGraphOut>;
  ingMap: Map<IngredientShortcode, AvailabilityIngredient>;
  inventoryByProduct: Map<string, Amount[]>;
};

const buildAvailabilityGroupInput = (
  key: string,
  ingredientId: IngredientShortcode,
  withAmount: AmountedContribution[],
  ingMap: ReadonlyMap<IngredientShortcode, AvailabilityIngredient>,
  inventoryByProduct: ReadonlyMap<string, Amount[]>,
): WAvailabilityGroup => {
  // Distinct candidate alternate ingredients (first-appearance order),
  // carrying their option_index and per-option scaled needs when present.
  const alternateOptionMeta = new Map<IngredientShortcode, number>();
  for (const c of withAmount) {
    for (const opt of c.alternateOptions) {
      if (
        opt.ingredientId !== ingredientId &&
        !alternateOptionMeta.has(opt.ingredientId)
      ) {
        alternateOptionMeta.set(opt.ingredientId, opt.optionIndex);
      }
    }
  }
  const alternates: WAvailabilityAlternate[] = Array.from(
    alternateOptionMeta.entries(),
  ).flatMap(([altId, optionIndex]) => {
    const altEntry = ingMap.get(altId);
    if (!altEntry) return [];
    const altNeeds: WAvailabilityNeed[] = withAmount.map((c) => {
      const matchedOpt = c.alternateOptions.find(
        (opt) => opt.ingredientId === altId,
      );
      const effAmount = matchedOpt?.amount ?? c.amount;
      return {
        amount: toWAmount(effAmount),
        line_index: c.lineIndex,
        optional: c.optional,
        ...(c.usage ? { usage: c.usage } : {}),
        ...(c.densityQualifier
          ? { density_qualifier: c.densityQualifier }
          : {}),
      };
    });
    return [
      {
        ingredient_id: altId,
        option_index: optionIndex,
        usually_on_hand: altEntry.usuallyOnHand,
        products: altEntry.product.map((p) => ({
          product: toWProductInput(p),
          on_hand: (inventoryByProduct.get(p.id) ?? []).map(toWAmount),
        })),
        needs: altNeeds,
      },
    ];
  });
  return {
    key,
    usually_on_hand: ingMap.get(ingredientId)?.usuallyOnHand ?? false,
    needs: withAmount.map((c) => ({
      amount: toWAmount(c.amount),
      line_index: c.lineIndex,
      optional: c.optional,
      ...(c.usage ? { usage: c.usage } : {}),
      ...(c.densityQualifier ? { density_qualifier: c.densityQualifier } : {}),
    })),
    products: (ingMap.get(ingredientId)?.product ?? []).map((p) => ({
      product: toWProductInput(p),
      on_hand: (inventoryByProduct.get(p.id) ?? []).map(toWAmount),
    })),
    ...(alternates.length > 0 ? { alternates } : {}),
  };
};

const buildRecipeAvailability = (
  recipe: Pick<RecipeGraphOut, "id" | "name">,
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
    { pricing }: { pricing: boolean },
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

    const distinctRecipeIds = uniq(lines.map((l) => l.recipeId));
    const roots = await getRecipesByIDs(
      this.db,
      await resolveAllPresent(this.db, "recipe", distinctRecipeIds),
      { displayImage: false },
    );
    const rootsByShortcode = new Map(roots.map((r) => [r.id, r]));
    if (roots.length === 0) return empty;

    // Sub-recipe bodies aren't on the parent (a `recipe` row carries only a
    // pointer + metadata), so the closure has to be fetched before expansion.
    const closure = await getSubRecipeClosure(this.db, roots, {
      displayImage: false,
    });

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
      via: toVia(n.via),
      optional: n.optional ?? false,
      usage: n.usage ?? null,
      densityQualifier: n.density_qualifier ?? null,
      alternateOptions: (n.alternate_options ?? []).flatMap((opt) => {
        const parsed = ingredientShortcode.safeParse(opt.ingredient_id);
        return parsed.success
          ? [
              {
                optionIndex: opt.option_index,
                ingredientId: parsed.data,
                name: opt.name,
                amount: opt.amount ? fromWAmount(opt.amount) : null,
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
        activeOptionIndex: node.active_option_index,
        decisionSource: node.decision_source,
        options: node.options.map((opt) => ({
          optionIndex: opt.option_index,
          kind: opt.kind,
          targetId: opt.target_id,
          name: opt.name,
          amount: opt.amount ? fromWAmount(opt.amount) : null,
          modifier: opt.modifier ?? null,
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
    const distinctIngredientIds = uniq([
      ...contributions.map((c) => c.ingredientId),
      ...contributions.flatMap((c) =>
        c.alternateOptions.map((opt) => opt.ingredientId),
      ),
      ...lines.flatMap((l) => collectDecisionSubstituteIds(l.decisions)),
    ]);
    const ingredientIds = await resolveIngredientIds(
      this.db,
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
    const substituteIdSet = new Set(
      lines.flatMap((l) => collectDecisionSubstituteIds(l.decisions)),
    );
    if (substituteIdSet.size > 0) {
      for (const c of contributions) {
        if (substituteIdSet.has(c.ingredientId)) {
          const loaded = ingMap.get(c.ingredientId);
          if (loaded) c.name = loaded.name;
        }
      }
    }

    // Rewrite derived-ingredient needs onto their raw source ingredient
    // (`cooked_g / yieldFactor`) using ONLY the derived ingredient's own product
    // graph so raw stock covers cooked needs and raw cup densities are never borrowed.
    const derivedConversions: Array<{
      item: WDerivedNeedItem;
      apply: (sourceAmount: Amount) => void;
    }> = [];
    for (const c of contributions) {
      const derivedIng = ingMap.get(c.ingredientId);
      const sourceIng = derivedIng?.derivedFromIngredientInternalId
        ? ingByInternalId.get(derivedIng.derivedFromIngredientInternalId)
        : undefined;
      if (
        derivedIng &&
        sourceIng &&
        derivedIng.yieldFactor != null &&
        derivedIng.yieldFactor > 0
      ) {
        if (c.amount == null) {
          c.ingredientId = sourceIng.id;
          c.name = sourceIng.name;
        } else {
          derivedConversions.push({
            item: {
              amount: toWAmount(c.amount),
              products: derivedIng.product.map(toWProductInput),
              ...(c.densityQualifier
                ? { density_qualifier: c.densityQualifier }
                : {}),
              yield_factor: derivedIng.yieldFactor,
            },
            apply: (sourceAmount) => {
              c.ingredientId = sourceIng.id;
              c.name = sourceIng.name;
              c.amount = sourceAmount;
              c.densityQualifier = null;
            },
          });
        }
      }
      for (const opt of c.alternateOptions) {
        const altDerived = ingMap.get(opt.ingredientId);
        const altSource = altDerived?.derivedFromIngredientInternalId
          ? ingByInternalId.get(altDerived.derivedFromIngredientInternalId)
          : undefined;
        const effAmount = opt.amount ?? c.amount;
        if (
          altDerived &&
          altSource &&
          altDerived.yieldFactor != null &&
          altDerived.yieldFactor > 0
        ) {
          if (effAmount == null) {
            opt.ingredientId = altSource.id;
            opt.name = altSource.name;
          } else {
            derivedConversions.push({
              item: {
                amount: toWAmount(effAmount),
                products: altDerived.product.map(toWProductInput),
                ...(c.densityQualifier
                  ? { density_qualifier: c.densityQualifier }
                  : {}),
                yield_factor: altDerived.yieldFactor,
              },
              apply: (sourceAmount) => {
                opt.ingredientId = altSource.id;
                opt.name = altSource.name;
                opt.amount = sourceAmount;
              },
            });
          }
        }
      }
    }
    if (derivedConversions.length > 0) {
      const converted = convertDerivedNeeds({
        items: derivedConversions.map((entry) => entry.item),
      });
      converted.source_amounts.forEach((sourceAmt, idx) => {
        if (sourceAmt) {
          derivedConversions[idx]?.apply(fromWAmount(sourceAmt));
        }
      });
    }

    const inventory = [...initialInventory, ...derivedSourceInventory];
    const inventoryByProduct = new Map<string, Amount[]>();
    for (const { productId, amount } of inventory) {
      const list = inventoryByProduct.get(productId);
      if (list) list.push(amount);
      else inventoryByProduct.set(productId, [amount]);
    }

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
  private async evaluateNeeds(lines: PlannedLine[]): Promise<EvaluatedNeeds> {
    const {
      contributions,
      blocked,
      decisionNodes,
      rootsByShortcode,
      ingMap,
      inventoryByProduct,
    } = await this.loadExpandedInputs(lines, { pricing: true });
    if (contributions.length === 0) {
      return {
        groups: [],
        blocked,
        decisionNodes,
        rootsByShortcode,
        pricedMappings: new Map<IngredientShortcode, UnitMapping[][]>(),
      };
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
        // Loaded with `pricing: true` above.
        const price = product.pricing?.effectivePrice;
        if (price == null) continue;
        mappingSets.push(getAllUnitMappingsFromProduct({ ...product, price }));
      }
      if (mappingSets.length > 0) {
        pricedMappings.set(ingredientId, mappingSets);
      }
    }

    const groupsInput: WAvailabilityGroup[] = evaluable
      .filter((g) => g.withAmount.length > 0)
      .map((g) =>
        buildAvailabilityGroupInput(
          g.ingredientId,
          g.ingredientId,
          g.withAmount,
          ingMap,
          inventoryByProduct,
        ),
      );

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
      decisionNodes,
      rootsByShortcode,
      pricedMappings,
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
    const groupsInput: WAvailabilityGroup[] = [];
    for (const [lineIndex, byIngredient] of contributionsByLine) {
      const entries = Array.from(byIngredient.entries()).map(
        ([ingredientId, all]) => {
          const withAmount = all.filter(
            (c): c is AmountedContribution => c.amount != null,
          );
          const key = `${lineIndex}:${ingredientId}`;
          if (withAmount.length > 0) {
            groupsInput.push(
              buildAvailabilityGroupInput(
                key,
                ingredientId,
                withAmount,
                ingMap,
                inventoryByProduct,
              ),
            );
          }
          return { key, ingredientId, all, withAmount };
        },
      );
      evaluableByLine.set(lineIndex, entries);
    }

    const byKey = new Map(
      (groupsInput.length
        ? evaluateAvailability({ groups: groupsInput }).groups
        : []
      ).map((g) => [g.key, g] as const),
    );

    const results: RecipeAvailability[] = [];
    for (const [lineIndex, shortcode] of recipeShortcodes.entries()) {
      const recipe = rootsByShortcode.get(shortcode);
      if (!recipe) continue;
      const groups: NeedGroup[] = (evaluableByLine.get(lineIndex) ?? []).map(
        ({ key, ingredientId, all, withAmount }) => ({
          ingredientId,
          name: all[0]?.name ?? "",
          usuallyOnHand: ingMap.get(ingredientId)?.usuallyOnHand ?? false,
          contributions: all,
          amountedContributions: withAmount,
          result: byKey.get(key),
        }),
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
  ): Promise<RecipeAvailability> {
    // Resolve first so a missing recipe 404s rather than returning an empty
    // availability that reads as "nothing needed".
    if (!resolvedId) await resolveOrThrow(this.db, "recipe", recipeShortcode);
    const { groups, blocked, rootsByShortcode } = await this.evaluateNeeds([
      { recipeId: recipeShortcode, scale: 1, decisions },
    ]);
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
   * `sources[].lineIndex` indexes back into `lines`, so the caller can
   * attribute each contribution to its meal/recipe; `sources[].via` names the
   * sub-recipe chain it came through.
   */
  async getAggregatedNeeds(lines: PlannedLine[]): Promise<{
    needs: AggregatedNeed[];
    unexpanded: BlockedSubRecipe[];
    decisionNodes: DecisionNode[];
  }> {
    const { groups, blocked, decisionNodes, pricedMappings } =
      await this.evaluateNeeds(lines);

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

    return { needs, unexpanded: blocked, decisionNodes };
  }
}
