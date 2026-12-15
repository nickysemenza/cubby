import type {
  WAmount,
  WDecisionLineInput,
  WDecisionRecipeInput,
  WLineOption,
  WRecipeDecisions,
  WRecipeLineDecision,
  WResolvedLineChoice,
} from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type {
  IngredientShortcode,
  ProductShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  DensityQualifier,
  RecipeDecisions,
  RecipeLineDecision,
  StoredIngredientQuantity,
  SubRecipeDecisionMode,
} from "@cubby/schemas/recipe-shared";
import type { ReadonlyDeep } from "type-fest";

import { wasm } from "~/lib/wasm";

type DecisionSource = "primary" | "recipe_default" | "decision";

export type DecisionLineOption =
  | {
      type: "ingredient";
      ingredient: { id: IngredientShortcode; name: string };
      amounts?: readonly Amount[];
      quantity?: StoredIngredientQuantity | null;
      modifier?: string | null;
      densityQualifier?: DensityQualifier | null;
    }
  | {
      type: "recipe";
      recipe: { id: RecipeShortcode; name: string };
      amounts?: readonly Amount[];
      quantity?: StoredIngredientQuantity | null;
      modifier?: string | null;
      densityQualifier?: DensityQualifier | null;
    };

type DecisionLineCommon = {
  id: string;
  amounts: readonly Amount[];
  quantity?: StoredIngredientQuantity | null;
  modifier?: string | null;
  densityQualifier?: DensityQualifier | null;
  optional?: boolean;
  options?: readonly DecisionLineOption[];
};

export type DecisionLineRow =
  | (DecisionLineCommon & {
      type: "ingredient";
      ingredient: { id: IngredientShortcode; name: string };
    })
  | (DecisionLineCommon & {
      type: "recipe";
      recipe: {
        id: RecipeShortcode;
        name: string;
        defaultSubstituteIngredientId?: IngredientShortcode | null;
        defaultSubstituteIngredientName?: string | null;
      };
    });

export type DecisionRecipeGraph = {
  id: RecipeShortcode;
  defaultSubstituteIngredientId?: IngredientShortcode | null;
  defaultSubstituteIngredientName?: string | null;
  sections: readonly {
    ingredients: readonly DecisionLineRow[];
  }[];
};

export type ResolvedLineChoice = (
  | { kind: "ingredient"; targetId: IngredientShortcode }
  | { kind: "recipe"; targetId: RecipeShortcode }
) & {
  name: string;
  amounts: Amount[];
  quantity: StoredIngredientQuantity | null;
  modifier: string | null;
  densityQualifier: DensityQualifier | null;
  excluded: boolean;
  subRecipeMode: SubRecipeDecisionMode;
  activeOptionIndex: number | null;
  decisionSource: DecisionSource;
};

/** Join a parent path prefix and child line id with `"/"`. */
export const joinLinePath = (prefix: string, lineId: string): string => {
  if (!prefix) return lineId;
  if (!lineId) return prefix;
  return `${prefix}/${lineId}`;
};

/**
 * True when any decision entry can affect recipe cost or nutrition totals.
 * Includes `subRecipeMode: "on_hand"` because `recipebridge::decisions::resolve_line`
 * keeps the homemade sub-recipe over a store-bought `defaultSubstituteIngredientId`.
 */
export const hasNutritionAffectingDecisions = (
  decisions: RecipeDecisions | null | undefined,
): boolean => {
  if (!decisions) return false;
  for (const d of Object.values(decisions)) {
    if (
      d.optionIndex !== undefined ||
      d.excluded !== undefined ||
      d.subRecipeMode === "on_hand" ||
      d.substituteIngredientId !== undefined ||
      d.productId !== undefined ||
      (d.amountsOverride !== undefined && d.amountsOverride.length > 0) ||
      d.retainedFraction !== undefined
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Strip default-only fields (`subRecipeMode: "expand"`, empty `amountsOverride`)
 * and drop keys with no remaining fields. Preserves explicit `optionIndex: 0`
 * (can override `Recipe.defaultSubstituteIngredientId`) and explicit
 * `excluded: false` (can opt an `optional: true` line into costing/shopping).
 */
export const pruneDefaultDecisions = (
  decisions: RecipeDecisions,
): RecipeDecisions => {
  const out: RecipeDecisions = {};
  for (const [path, entry] of Object.entries(decisions)) {
    if (!path) continue;
    const cleaned: RecipeLineDecision = {};
    if (entry.optionIndex !== undefined) {
      cleaned.optionIndex = entry.optionIndex;
    }
    if (entry.excluded !== undefined) {
      cleaned.excluded = entry.excluded;
    }
    if (entry.subRecipeMode === "on_hand") {
      cleaned.subRecipeMode = "on_hand";
    }
    if (entry.substituteIngredientId !== undefined) {
      cleaned.substituteIngredientId = entry.substituteIngredientId;
    }
    if (entry.productId !== undefined) cleaned.productId = entry.productId;
    if (
      entry.amountsOverride !== undefined &&
      entry.amountsOverride.length > 0
    ) {
      cleaned.amountsOverride = entry.amountsOverride;
    }
    if (entry.retainedFraction !== undefined) {
      cleaned.retainedFraction = entry.retainedFraction;
    }
    if (Object.keys(cleaned).length > 0) {
      out[path] = cleaned;
    }
  }
  return out;
};

const toWAmountLocal = (a: Amount): WAmount => {
  const out: WAmount = { value: a.value, unit: a.unit };
  if (a.upperValue != null) out.upper_value = a.upperValue;
  return out;
};

const lookupSubstituteName = (
  id: IngredientShortcode,
  substituteNames?: Map<string, string> | Readonly<Record<string, string>>,
): string | undefined => {
  if (!substituteNames) return undefined;
  return substituteNames instanceof Map
    ? substituteNames.get(id)
    : substituteNames[id];
};

/** Convert camelCase TS `RecipeDecisions` to snake_case WASM `WRecipeDecisions`. */
export const toWRecipeDecisions = (
  decisions: RecipeDecisions | null | undefined,
  substituteNames?: Map<string, string> | Readonly<Record<string, string>>,
): WRecipeDecisions => {
  const out: WRecipeDecisions = {};
  if (!decisions) return out;
  for (const [path, entry] of Object.entries(decisions)) {
    if (!path) continue;
    const w: WRecipeLineDecision = {};
    if (entry.optionIndex !== undefined) w.option_index = entry.optionIndex;
    if (entry.excluded !== undefined) w.excluded = entry.excluded;
    if (entry.subRecipeMode !== undefined) {
      w.sub_recipe_mode = entry.subRecipeMode;
    }
    if (entry.substituteIngredientId !== undefined) {
      w.substitute_ingredient_id = entry.substituteIngredientId;
      const subName = lookupSubstituteName(
        entry.substituteIngredientId,
        substituteNames,
      );
      if (subName) w.substitute_ingredient_name = subName;
    }
    if (entry.amountsOverride && entry.amountsOverride.length > 0) {
      w.amounts_override = entry.amountsOverride.map(toWAmountLocal);
    }
    if (entry.retainedFraction !== undefined) {
      w.retained_fraction = entry.retainedFraction;
    }
    if (entry.productId !== undefined) w.product_id = entry.productId;
    if (Object.keys(w).length > 0) {
      out[path] = w;
    }
  }
  return out;
};

/** Product choices that are new to this occurrence, keyed by exact line path. */
export const newRecipeProductChoices = (
  decisions: RecipeDecisions | null | undefined,
  previous?: RecipeDecisions | null,
): Array<[string, ProductShortcode]> =>
  Object.entries(decisions ?? {}).flatMap(([path, entry]) => {
    const prior = previous?.[path];
    return entry.productId &&
      (entry.productId !== prior?.productId ||
        entry.optionIndex !== prior.optionIndex ||
        entry.substituteIngredientId !== prior.substituteIngredientId ||
        entry.subRecipeMode !== prior.subRecipeMode)
      ? [[path, entry.productId]]
      : [];
  });

export const hasRecipeProductChoices = (
  decisions: RecipeDecisions | null | undefined,
): boolean =>
  Object.values(decisions ?? {}).some((entry) => entry.productId !== undefined);

/** A product may be assigned only to its own ingredient on an active line. */
export const recipeProductChoiceFits = (
  line: ResolvedLineChoice | undefined,
  linkedIngredientId: IngredientShortcode | undefined,
): boolean =>
  line?.kind === "ingredient" &&
  !line.excluded &&
  line.targetId === linkedIngredientId;

/** Product choices belong to the original batch, so a copied plan starts unresolved. */
export const withoutRecipeProductChoices = (
  decisions: RecipeDecisions,
): RecipeDecisions => {
  const next: RecipeDecisions = {};
  for (const [path, entry] of Object.entries(decisions)) {
    const { productId: _productId, ...otherDecisions } = entry;
    next[path] = otherDecisions;
  }
  return pruneDefaultDecisions(next);
};

/** Collect unique ad-hoc `substituteIngredientId`s referenced across `decisions`. */
export const collectDecisionSubstituteIds = (
  decisions: RecipeDecisions | null | undefined,
): IngredientShortcode[] => {
  if (!decisions) return [];
  const ids = new Set<IngredientShortcode>();
  for (const entry of Object.values(decisions)) {
    if (entry.substituteIngredientId) {
      ids.add(entry.substituteIngredientId);
    }
  }
  return [...ids];
};

const fromWAmountLocal = (a: ReadonlyDeep<WAmount>): Amount => {
  const out: Amount = { value: a.value, unit: a.unit };
  if (a.upper_value != null) out.upperValue = a.upper_value;
  return out;
};

const toWDecisionOption = (opt: DecisionLineOption): WLineOption => ({
  kind: opt.type,
  target_id: opt.type === "ingredient" ? opt.ingredient.id : opt.recipe.id,
  name: opt.type === "ingredient" ? opt.ingredient.name : opt.recipe.name,
  amounts: (opt.amounts ?? []).map(toWAmountLocal),
  ...(opt.quantity ? { quantity: opt.quantity } : {}),
  ...(opt.modifier != null ? { modifier: opt.modifier } : {}),
  ...(opt.densityQualifier ? { density_qualifier: opt.densityQualifier } : {}),
});

const toWDecisionLine = (row: DecisionLineRow): WDecisionLineInput => ({
  id: row.id,
  kind: row.type,
  target_id: row.type === "ingredient" ? row.ingredient.id : row.recipe.id,
  name: row.type === "ingredient" ? row.ingredient.name : row.recipe.name,
  amounts: row.amounts.map(toWAmountLocal),
  ...(row.quantity ? { quantity: row.quantity } : {}),
  ...(row.modifier != null ? { modifier: row.modifier } : {}),
  ...(row.densityQualifier ? { density_qualifier: row.densityQualifier } : {}),
  ...(row.optional ? { optional: true } : {}),
  ...(row.options && row.options.length > 0
    ? { options: row.options.map(toWDecisionOption) }
    : {}),
  ...(row.type === "recipe" && row.recipe.defaultSubstituteIngredientId
    ? {
        default_substitute_ingredient_id:
          row.recipe.defaultSubstituteIngredientId,
      }
    : {}),
  ...(row.type === "recipe" && row.recipe.defaultSubstituteIngredientName
    ? {
        default_substitute_ingredient_name:
          row.recipe.defaultSubstituteIngredientName,
      }
    : {}),
});

const toWDecisionRecipe = (
  recipe: DecisionRecipeGraph,
): WDecisionRecipeInput => ({
  id: recipe.id,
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
  lines: recipe.sections.flatMap((section) =>
    section.ingredients.map(toWDecisionLine),
  ),
});

const fromWResolvedLineChoice = (
  resolved: ReadonlyDeep<WResolvedLineChoice>,
): ResolvedLineChoice => {
  // SAFETY: `WQuantity` is recipebridge's exact serde mirror of `StoredIngredientQuantity`
  // round-tripped from the caller's own input line.
  const quantity = (resolved.quantity ??
    null) as StoredIngredientQuantity | null;
  const common = {
    name: resolved.name,
    amounts: resolved.amounts.map(fromWAmountLocal),
    quantity,
    modifier: resolved.modifier ?? null,
    densityQualifier: resolved.density_qualifier ?? null,
    excluded: resolved.excluded,
    subRecipeMode: resolved.sub_recipe_mode,
    activeOptionIndex: resolved.active_option_index ?? null,
    decisionSource: resolved.decision_source,
  };
  return resolved.kind === "ingredient"
    ? {
        ...common,
        kind: "ingredient",
        // SAFETY: round-tripped verbatim from the caller's typed input row or stored decision.
        targetId: resolved.target_id as IngredientShortcode,
      }
    : {
        ...common,
        kind: "recipe",
        // SAFETY: round-tripped verbatim from the caller's typed input row or stored decision.
        targetId: resolved.target_id as RecipeShortcode,
      };
};

/**
 * Resolve one recipe line under Rust's 3-layer decision precedence:
 * 1. `decisions[linePath]`
 * 2. Target sub-recipe's `defaultSubstituteIngredientId`
 * 3. Option 0 (primary authored row)
 */
export const resolveLineChoice = (
  row: DecisionLineRow,
  linePath: string,
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>> = {},
  decisions?: RecipeDecisions | null,
  substituteNames?: Map<string, string> | Readonly<Record<string, string>>,
): ResolvedLineChoice => {
  const targetRecipe =
    row.type === "recipe" ? recipeMap[row.recipe.id] : undefined;
  const defaultSubId =
    targetRecipe?.defaultSubstituteIngredientId ??
    (row.type === "recipe" ? row.recipe.defaultSubstituteIngredientId : null) ??
    null;
  const defaultSubName =
    targetRecipe?.defaultSubstituteIngredientName ??
    (row.type === "recipe"
      ? row.recipe.defaultSubstituteIngredientName
      : null) ??
    null;
  const wDecisions = toWRecipeDecisions(decisions, substituteNames);
  const resolved = wasm.resolve_line_choice({
    line: toWDecisionLine(row),
    line_path: linePath,
    ...(defaultSubId ? { default_substitute_ingredient_id: defaultSubId } : {}),
    ...(defaultSubName
      ? { default_substitute_ingredient_name: defaultSubName }
      : {}),
    decisions: wDecisions,
  });
  return fromWResolvedLineChoice(resolved);
};

type CachedDecisionResult = {
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>>;
  decisions: RecipeDecisions | null | undefined;
  substituteNames:
    | Map<string, string>
    | Readonly<Record<string, string>>
    | undefined;
  result: {
    resolvedByPath: Map<string, ResolvedLineChoice>;
    subRecipePaths: Map<RecipeShortcode, string[]>;
  };
};

const recipeDecisionsCache = new WeakMap<
  DecisionRecipeGraph,
  CachedDecisionResult
>();

/**
 * Resolve every active line in a recipe tree and collect sub-recipe occurrence
 * paths in ONE Rust/WASM crossing (`recipebridge::resolve_recipe_decisions`).
 */
export const resolveRecipeDecisions = (
  root: DecisionRecipeGraph,
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>>,
  decisions?: RecipeDecisions | null,
  substituteNames?: Map<string, string> | Readonly<Record<string, string>>,
): {
  resolvedByPath: Map<string, ResolvedLineChoice>;
  subRecipePaths: Map<RecipeShortcode, string[]>;
} => {
  const cached = recipeDecisionsCache.get(root);
  if (
    cached &&
    cached.recipeMap === recipeMap &&
    cached.decisions === decisions &&
    cached.substituteNames === substituteNames
  ) {
    return cached.result;
  }
  const recipesById = new Map<string, DecisionRecipeGraph>();
  recipesById.set(root.id, root);
  for (const recipe of Object.values(recipeMap)) {
    recipesById.set(recipe.id, recipe);
  }
  const output = wasm.resolve_recipe_decisions({
    root_id: root.id,
    recipes: [...recipesById.values()].map(toWDecisionRecipe),
    decisions: toWRecipeDecisions(decisions, substituteNames),
  });
  const resolvedByPath = new Map<string, ResolvedLineChoice>();
  for (const entry of output.entries) {
    resolvedByPath.set(
      entry.line_path,
      fromWResolvedLineChoice(entry.resolved),
    );
  }
  const subRecipePaths = new Map<RecipeShortcode, string[]>();
  for (const entry of output.sub_recipe_paths) {
    // SAFETY: round-tripped verbatim from the caller's typed recipe graph.
    subRecipePaths.set(entry.sub_recipe_id as RecipeShortcode, [
      ...entry.paths,
    ]);
  }
  const result = { resolvedByPath, subRecipePaths };
  recipeDecisionsCache.set(root, {
    recipeMap,
    decisions,
    substituteNames,
    result,
  });
  return result;
};

/**
 * Walk active lines transitively from `root` to find every `linePath` whose
 * Option 0 targets `subRecipeId` (for multi-occurrence sub-recipe toggles).
 */
export const collectSubRecipeLinePaths = (
  root: DecisionRecipeGraph,
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>>,
  subRecipeId: RecipeShortcode,
  decisions?: RecipeDecisions | null,
): string[] => {
  const { subRecipePaths } = resolveRecipeDecisions(root, recipeMap, decisions);
  return subRecipePaths.get(subRecipeId) ?? [];
};

export type RecipeLineDecisionPatch = {
  [K in keyof RecipeLineDecision]?: RecipeLineDecision[K] | undefined;
};

/**
 * Apply a decision patch to either every occurrence of a sub-recipe (`scope = "all"`)
 * or a single line (`scope = "single"`), then prune default/empty entries.
 */
export const applySubRecipeDecision = (
  decisions: RecipeDecisions,
  allPaths: readonly string[],
  singlePath: string,
  patch: RecipeLineDecisionPatch,
  scope: "all" | "single",
): RecipeDecisions => {
  const targets =
    scope === "all" && allPaths.length > 0 ? allPaths : [singlePath];
  const next: RecipeDecisions = { ...decisions };
  for (const path of targets) {
    const merged: RecipeLineDecision = { ...next[path] };
    if (
      ("optionIndex" in patch && patch.optionIndex !== merged.optionIndex) ||
      ("substituteIngredientId" in patch &&
        patch.substituteIngredientId !== merged.substituteIngredientId) ||
      ("subRecipeMode" in patch && patch.subRecipeMode !== merged.subRecipeMode)
    ) {
      delete merged.productId;
    }
    if ("productId" in patch) {
      if (patch.productId === undefined) delete merged.productId;
      else merged.productId = patch.productId;
    }
    if ("optionIndex" in patch) {
      if (patch.optionIndex === undefined) delete merged.optionIndex;
      else merged.optionIndex = patch.optionIndex;
    }
    if ("excluded" in patch) {
      if (patch.excluded === undefined) delete merged.excluded;
      else merged.excluded = patch.excluded;
    }
    if ("subRecipeMode" in patch) {
      if (patch.subRecipeMode === undefined) delete merged.subRecipeMode;
      else merged.subRecipeMode = patch.subRecipeMode;
    }
    if ("substituteIngredientId" in patch) {
      if (patch.substituteIngredientId === undefined) {
        delete merged.substituteIngredientId;
      } else {
        merged.substituteIngredientId = patch.substituteIngredientId;
      }
    }
    if ("amountsOverride" in patch) {
      if (patch.amountsOverride === undefined) delete merged.amountsOverride;
      else merged.amountsOverride = patch.amountsOverride;
    }
    next[path] = merged;
  }
  return pruneDefaultDecisions(next);
};
