import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { MealFilters } from "@cubby/schemas/meal";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { useMemo } from "react";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import { mealDateLabel } from "~/features/meal/meal-format";
import { compactCostText, estimateStatusText } from "~/lib/nutrition-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { NoneValue } from "~/ui/primitives/none-value";

import { defineListOverride } from "../../entity/list-columns/types";

type MealListItem = ListRowOf<"meal">;
const columnHelper = createCubbyColumnHelper<MealListItem>();

export function mealNameUpdate(newName: string) {
  return { name: newName.trim() || null };
}

/**
 * The `/meals?view=table` surface: inline rename/reschedule, delete (row +
 * bulk). Cost stays unsortable on purpose: it is a read-time rollup of
 * `recipe.totals x scale` summed through the estimate engine, and a SQL
 * ORDER BY cannot preserve partial/pending/unavailable semantics.
 */
export const mealListOverride = defineListOverride<MealListItem, MealFilters>({
  use() {
    const updateMealMutation = useUpdateMutation({
      mutationFn: entityMutationOptionsFactory("meal", "update"),
      entity: "meal",
    });
    // NOT `useNameEditable` — it hardcodes `{ name: newName }`, which would
    // persist `""` on a cleared name and defeat the date fallback (an empty
    // edit must write `null`).
    const nameEditable = useMemo(
      () => ({
        onSave: async (newName: string, meal: MealListItem) => {
          await updateMealMutation.mutateAsync({
            id: meal.id,
            data: mealNameUpdate(newName),
          });
        },
        getValue: (meal: MealListItem) => meal.name,
      }),
      // oxlint-disable-next-line react/exhaustive-deps -- The fresh wrapper is intentionally excluded; stable semantic members govern this hook.
      [updateMealMutation.mutateAsync],
    );

    const overrides = useMemo(
      () =>
        createCubbyColumnCollection<MealListItem>((add) => {
          add(
            columnHelper.display({
              id: "cost",
              header: "Cost",
              size: 112,
              meta: attachCubbyColumnMeta({ numeric: true }),
              cell: (info) => {
                const meal = info.row.original;
                const estimate = meal.totals?.cost;
                if (!estimate) return <NoneValue />;
                if (!hasKnownEstimate(estimate)) {
                  return (
                    <NoneValue
                      title={estimateStatusText(estimate) ?? undefined}
                    />
                  );
                }
                return (
                  <span
                    className="font-mono whitespace-nowrap tabular-nums"
                    title={
                      fieldValueOf(meal.fields.costTotalLabel) ?? undefined
                    }
                  >
                    {compactCostText(estimate)}
                  </span>
                );
              },
            }),
          );
        }),
      [],
    );

    const list = useMemo(
      () => ({
        deletable: true as const,
        nameClassName: "w-56",
        nameEditable,
        // Same fallback the Name column uses, so the confirm dialog names an
        // unnamed meal by its date instead of its id.
        deleteEmptyLabel: mealDateLabel,
      }),
      [nameEditable],
    );
    return { overrides, list };
  },
});
