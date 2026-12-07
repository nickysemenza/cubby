import type {
  WAmount,
  WRecipeDecisions,
  WRecipeLineDecision,
} from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type {
  DensityQualifier,
  RecipeDecisions,
  RecipeLineDecision,
  StoredIngredientQuantity,
  SubRecipeDecisionMode,
} from "@cubby/schemas/recipe-shared";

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
 * True when any decision entry affects recipe cost or nutrition totals.
 * Pure `subRecipeMode: "on_hand"` does NOT affect nutrition/cost (a pre-made
 * sauce still contributes its full cost and calories to the dish).
 */
export const hasNutritionAffectingDecisions = (
  decisions: RecipeDecisions | null | undefined,
): boolean => {
  if (!decisions) return false;
  for (const d of Object.values(decisions)) {
    if (
      d.optionIndex !== undefined ||
      d.excluded === true ||
      d.substituteIngredientId !== undefined ||
      (d.amountsOverride !== undefined && d.amountsOverride.length > 0) ||
      d.retainedFraction !== undefined
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Strip default-only fields (`excluded: false`, `subRecipeMode: "expand"`,
 * empty `amountsOverride`) and drop keys with no remaining fields. Preserves
 * explicit `optionIndex: 0` because it can override `Recipe.defaultSubstituteIngredientId`.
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
    if (entry.excluded === true) {
      cleaned.excluded = true;
    }
    if (entry.subRecipeMode === "on_hand") {
      cleaned.subRecipeMode = "on_hand";
    }
    if (entry.substituteIngredientId !== undefined) {
      cleaned.substituteIngredientId = entry.substituteIngredientId;
    }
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
    if (Object.keys(w).length > 0) {
      out[path] = w;
    }
  }
  return out;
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

const hasMeasuredQuantity = (
  q: StoredIngredientQuantity | null | undefined,
): boolean =>
  q?.kind === "measured" &&
  q.value.equivalents.some((eq) => eq.terms.length > 0);

const nonEmptyString = (s: string | null | undefined): string | null => {
  const trimmed = s?.trim();
  return trimmed ? trimmed : null;
};

const resolveFromOption = (
  row: DecisionLineRow,
  opt: DecisionLineOption,
  activeOptionIndex: number,
  excluded: boolean,
  subRecipeMode: SubRecipeDecisionMode,
  decisionSource: DecisionSource,
): ResolvedLineChoice => {
  const optHasAmounts = (opt.amounts?.length ?? 0) > 0;
  const optHasQty = hasMeasuredQuantity(opt.quantity);
  const amounts =
    optHasAmounts || optHasQty ? [...(opt.amounts ?? [])] : [...row.amounts];
  const quantity =
    optHasAmounts || optHasQty
      ? (opt.quantity ?? null)
      : (row.quantity ?? null);
  const modifier = nonEmptyString(opt.modifier) ?? nonEmptyString(row.modifier);
  const densityQualifier = opt.densityQualifier ?? row.densityQualifier ?? null;
  const common = {
    amounts,
    quantity,
    modifier,
    densityQualifier,
    excluded,
    subRecipeMode,
    activeOptionIndex,
    decisionSource,
  };
  return opt.type === "ingredient"
    ? {
        ...common,
        kind: "ingredient",
        targetId: opt.ingredient.id,
        name: opt.ingredient.name,
      }
    : {
        ...common,
        kind: "recipe",
        targetId: opt.recipe.id,
        name: opt.recipe.name,
      };
};

const resolveFromPrimary = (
  row: DecisionLineRow,
  excluded: boolean,
  subRecipeMode: SubRecipeDecisionMode,
  decisionSource: DecisionSource,
): ResolvedLineChoice => {
  const common = {
    amounts: [...row.amounts],
    quantity: row.quantity ?? null,
    modifier: row.modifier ?? null,
    densityQualifier: row.densityQualifier ?? null,
    excluded,
    subRecipeMode,
    activeOptionIndex: 0,
    decisionSource,
  };
  return row.type === "ingredient"
    ? {
        ...common,
        kind: "ingredient",
        targetId: row.ingredient.id,
        name: row.ingredient.name,
      }
    : {
        ...common,
        kind: "recipe",
        targetId: row.recipe.id,
        name: row.recipe.name,
      };
};

/**
 * Pure TS mirror of Rust `recipebridge::decisions::resolve_line` for UI display.
 * Enforces exact 3-layer precedence:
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
  const decision = decisions?.[linePath];
  const excluded = decision?.excluded === true;
  const subRecipeMode: SubRecipeDecisionMode =
    decision?.subRecipeMode ?? "expand";
  const options = row.options ?? [];
  const primaryName =
    row.type === "ingredient" ? row.ingredient.name : row.recipe.name;

  let resolved: ResolvedLineChoice;

  if (decision?.substituteIngredientId) {
    const subId = decision.substituteIngredientId;
    const subName =
      nonEmptyString(lookupSubstituteName(subId, substituteNames)) ??
      primaryName;
    resolved = {
      kind: "ingredient",
      targetId: subId,
      name: subName,
      amounts: [...row.amounts],
      quantity: row.quantity ?? null,
      modifier: row.modifier ?? null,
      densityQualifier: row.densityQualifier ?? null,
      excluded,
      subRecipeMode,
      activeOptionIndex: null,
      decisionSource: "decision",
    };
  } else if (decision?.optionIndex !== undefined) {
    const idx = decision.optionIndex;
    if (idx === 0) {
      resolved = resolveFromPrimary(row, excluded, subRecipeMode, "decision");
    } else {
      const opt = options[idx - 1];
      resolved = opt
        ? resolveFromOption(row, opt, idx, excluded, subRecipeMode, "decision")
        : resolveFromPrimary(row, excluded, subRecipeMode, "primary");
    }
  } else if (subRecipeMode === "on_hand" && row.type === "recipe") {
    resolved = resolveFromPrimary(row, excluded, subRecipeMode, "decision");
  } else if (row.type === "recipe") {
    const targetRecipe = recipeMap[row.recipe.id];
    const defaultSubId =
      targetRecipe?.defaultSubstituteIngredientId ??
      row.recipe.defaultSubstituteIngredientId ??
      null;
    const defaultSubName =
      targetRecipe?.defaultSubstituteIngredientName ??
      row.recipe.defaultSubstituteIngredientName ??
      null;

    if (defaultSubId) {
      const matchingIdx = options.findIndex(
        (opt) =>
          opt.type === "ingredient" && opt.ingredient.id === defaultSubId,
      );
      if (matchingIdx >= 0) {
        const opt = options[matchingIdx]!;
        resolved = resolveFromOption(
          row,
          opt,
          matchingIdx + 1,
          excluded,
          subRecipeMode,
          "recipe_default",
        );
      } else {
        resolved = {
          kind: "ingredient",
          targetId: defaultSubId,
          name: nonEmptyString(defaultSubName) ?? primaryName,
          amounts: [...row.amounts],
          quantity: row.quantity ?? null,
          modifier: row.modifier ?? null,
          densityQualifier: row.densityQualifier ?? null,
          excluded,
          subRecipeMode,
          activeOptionIndex: null,
          decisionSource: "recipe_default",
        };
      }
    } else {
      resolved = resolveFromPrimary(
        row,
        excluded,
        subRecipeMode,
        excluded ? "decision" : "primary",
      );
    }
  } else {
    resolved = resolveFromPrimary(
      row,
      excluded,
      subRecipeMode,
      excluded ? "decision" : "primary",
    );
  }

  if (decision?.amountsOverride && decision.amountsOverride.length > 0) {
    resolved = {
      ...resolved,
      amounts: [...decision.amountsOverride],
      quantity: null,
      decisionSource: "decision",
    };
  }

  if (excluded) {
    resolved = { ...resolved, decisionSource: "decision" };
  }

  return resolved;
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
  const paths: string[] = [];

  const walk = (
    recipe: DecisionRecipeGraph,
    prefix: string,
    visited: ReadonlySet<RecipeShortcode>,
  ) => {
    for (const section of recipe.sections) {
      for (const row of section.ingredients) {
        const linePath = joinLinePath(prefix, row.id);
        if (row.type === "recipe" && row.recipe.id === subRecipeId) {
          paths.push(linePath);
        }
        const resolved = resolveLineChoice(row, linePath, recipeMap, decisions);
        if (
          !resolved.excluded &&
          resolved.kind === "recipe" &&
          !visited.has(resolved.targetId)
        ) {
          const child = recipeMap[resolved.targetId];
          if (child) {
            walk(child, linePath, new Set([...visited, resolved.targetId]));
          }
        }
      }
    }
  };

  walk(root, "", new Set<RecipeShortcode>([root.id]));
  return paths;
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
