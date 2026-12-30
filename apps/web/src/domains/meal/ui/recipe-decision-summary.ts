import type {
  RecipeDecisions,
  RecipeLineDecision,
} from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { formatPercent } from "~/lib/number-format";
import { formatDisplayQuantity } from "~/lib/quantity-presentation";
import {
  hasNutritionAffectingDecisions,
  pruneDefaultDecisions,
} from "~/lib/recipe-decisions";

export type DecisionSummary = {
  pruned: RecipeDecisions;
  entries: Array<[string, RecipeLineDecision]>;
  total: number;
  onHandCount: number;
  affectsNutrition: boolean;
};

/** Summarize active (non-default) recipe decisions for compact meal badges & sheets. */
export function summarizeRecipeDecisions(
  decisions: RecipeDecisions | null | undefined,
): DecisionSummary {
  const pruned = decisions ? pruneDefaultDecisions(decisions) : {};
  const entries = Object.entries(pruned);
  const onHandCount = entries.filter(
    ([, entry]) => entry.subRecipeMode === "on_hand",
  ).length;

  return {
    pruned,
    entries,
    total: entries.length,
    onHandCount,
    affectsNutrition: hasNutritionAffectingDecisions(pruned),
  };
}

/** Compact badge copy for a meal recipe row (e.g. "2 choices", "1 on hand", "2 choices · 1 on hand"). */
export function formatDecisionBadgeText(summary: DecisionSummary): string {
  if (summary.total === 0) return "";
  if (summary.onHandCount === summary.total) {
    return `${summary.onHandCount} on hand`;
  }
  const base = countLabel(summary.total, "choice");
  if (summary.onHandCount > 0) {
    return `${base} · ${summary.onHandCount} on hand`;
  }
  return base;
}

/** Human-readable chip label for a single line decision when only the stored decision map is available. */
export function formatLineDecisionLabel(entry: RecipeLineDecision): string {
  const parts: string[] = [];
  if (entry.excluded === true) parts.push("Excluded");
  else if (entry.excluded === false) parts.push("Included");
  if (entry.subRecipeMode === "on_hand") parts.push("Already made");
  if (entry.productId !== undefined) parts.push("Product chosen");
  if (entry.substituteIngredientId !== undefined) parts.push("Substituted");
  else if (entry.optionIndex !== undefined) {
    parts.push(
      entry.optionIndex === 0
        ? "Primary option"
        : `Option ${entry.optionIndex + 1}`,
    );
  }
  if (entry.amountsOverride && entry.amountsOverride.length > 0) {
    const first = entry.amountsOverride[0]!;
    parts.push(formatDisplayQuantity(first.value, first.unit));
  }
  if (entry.retainedFraction !== undefined)
    parts.push(`${formatPercent(entry.retainedFraction)} retained`);
  return parts.join(" · ") || "Custom choice";
}

/** Return a copy of `decisions` with one line path removed and defaults pruned. */
export function removeLineDecision(
  decisions: RecipeDecisions | null | undefined,
  linePath: string,
): RecipeDecisions {
  if (!decisions) return {};
  const next: RecipeDecisions = { ...decisions };
  delete next[linePath];
  return pruneDefaultDecisions(next);
}
