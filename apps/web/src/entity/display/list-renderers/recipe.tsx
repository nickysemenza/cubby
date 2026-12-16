import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  hasKnownEstimate,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { totalsLookStuck } from "~/entity/presentation/recipe-totals-staleness";
import {
  estimatePerRecipeUnit,
  getServingBasis,
  perUnitSuffix,
} from "~/entity/presentation/recipe-utils";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import {
  compactCostText,
  compactEstimateText,
  estimateStatusText,
} from "~/lib/nutrition-format";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Button } from "~/ui/primitives/button";
import { NoneValue } from "~/ui/primitives/none-value";
import { Row } from "~/ui/surfaces/row";

import type { ListRenderer, ListRowOf } from "../list-renderer-types";

type RecipeRow = ListRowOf<"recipe">;

/**
 * The cell shown when a recipe's totals are null but it's plausibly stuck: a
 * "Pending" marker plus, on the cost column, a one-click recompute.
 */
function StuckTotalsCell({
  recipe,
  withAction,
}: {
  recipe: RecipeRow;
  withAction: boolean;
}) {
  const recompute = useActionMutation({
    mutationFn: recipeOperations.recomputeOne.mutationOptions,
    success: "Recomputed recipe totals.",
  });
  const notCosted = (
    <span className="text-2xs text-muted-foreground">Pending</span>
  );
  if (!withAction) return notCosted;
  return (
    <Row align="center" gap="xs">
      {notCosted}
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={recompute.isPending}
        title="Recompute this recipe's cost and nutrition"
        onClick={(e) => {
          e.stopPropagation();
          recompute.mutate({ id: recipe.id });
        }}
      >
        <ResetIcon className={recompute.isPending ? "animate-spin" : ""} />
        Recompute
      </Button>
    </Row>
  );
}

/** One estimate column (cost or calories) over the recipe's stored totals. */
const estimateColumn =
  (metric: "cost" | "kcal"): ListRenderer<"recipe"> =>
  (helper) => {
    const getEstimate = (row: RecipeRow) => {
      const effectiveRowTotals = fieldValueOf(row.fields.totals);
      return metric === "cost"
        ? effectiveRowTotals?.cost
        : effectiveRowTotals?.nutrition.kcal;
    };
    // The primary figure is the server's text; only the per-serving subline
    // below is still derived here.
    const labelKey =
      metric === "cost" ? "costTotalLabel" : "caloriesTotalLabel";
    return createCubbyColumnCollection((add) => {
      add(
        helper.accessor(
          (row) => {
            const estimate = getEstimate(row);
            return estimate && hasKnownEstimate(estimate)
              ? estimate.lower
              : undefined;
          },
          {
            id: metric === "cost" ? "costTotal" : "caloriesTotal",
            header: metric === "cost" ? "Cost" : "Calories",
            meta: {
              numeric: true,
              className: "w-32",
            },
            sortUndefined: "last",
            cell: (info) => {
              const recipe = info.row.original;
              const estimate = getEstimate(recipe);
              const totalsResult = recipe.fields.totals?.result;
              const stale =
                totalsResult?.kind === "cached" &&
                totalsResult.freshness === "stale";
              if (!estimate || estimate.status === "pending")
                return totalsLookStuck(recipe) ? (
                  <StuckTotalsCell
                    recipe={recipe}
                    withAction={metric === "cost"}
                  />
                ) : (
                  <span className="text-muted-foreground">Pending</span>
                );
              if (!hasKnownEstimate(estimate))
                return (
                  <NoneValue
                    title={estimateStatusText(estimate) ?? undefined}
                  />
                );
              const perItem = getServingBasis(recipe);
              const fullLabel = fieldValueOf(recipe.fields[labelKey]);
              const coverageNote = hasKnownEstimate(estimate)
                ? `${estimate.coverage.covered}/${estimate.coverage.total} ingredient rows covered`
                : undefined;
              const tooltip = [fullLabel, coverageNote]
                .filter(Boolean)
                .join(" · ");
              const formatCompact = (value: MeasureEstimate) =>
                metric === "cost"
                  ? compactCostText(value)
                  : compactEstimateText(value, "kcal");
              const primaryText = formatCompact(estimate);
              const perText =
                perItem && hasKnownEstimate(estimate)
                  ? formatCompact(estimatePerRecipeUnit(estimate, perItem))
                  : null;
              return (
                <span
                  className="inline-flex items-baseline gap-1 font-mono whitespace-nowrap tabular-nums"
                  title={tooltip || undefined}
                >
                  <span>
                    {primaryText}
                    {metric === "kcal" ? (
                      <span className="ml-0.5 text-2xs font-normal text-muted-foreground">
                        kcal
                      </span>
                    ) : null}
                  </span>
                  {stale && (
                    <span className="text-2xs font-normal text-muted-foreground">
                      Stale
                    </span>
                  )}
                  {perText && perItem ? (
                    <span className="text-2xs text-muted-foreground">
                      <span aria-hidden>· </span>
                      {perText}
                      {perUnitSuffix(perItem.noun, { short: true })}
                    </span>
                  ) : null}
                </span>
              );
            },
          },
        ),
      );
    });
  };

export const recipeListRenderers = {
  "estimate-cost": estimateColumn("cost"),
  "estimate-kcal": estimateColumn("kcal"),
} as const;
