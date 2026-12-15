import type { diaryFoodEditImpactInput } from "@cubby/schemas/diary";
import { countLabel } from "@cubby/shared/pluralize";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { formatDateSpan } from "~/lib/date-span";
import { formatCount } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

export function FoodEditImpactBanner(
  input: z.input<typeof diaryFoodEditImpactInput>,
) {
  const impact = useQuery(diary.foodEditImpact.queryOptions(input)).data;
  if (!impact || (!impact.totalDirectServings && !impact.usedInRecipeCount))
    return null;
  const delta = impact.estimatedKcalDelta;
  return (
    <Stack gap="xs" className="min-w-0 border-t border-border pt-2">
      <p className="text-sm font-medium">Nutrition edit impact</p>
      <Description size="xs">
        {countLabel(impact.totalDirectServings, "direct serving")}
        {impact.dateSpan &&
          ` · ${formatDateSpan(impact.dateSpan.firstDate, impact.dateSpan.lastDate)}`}
      </Description>
      {impact.affectedMembers.length > 0 && (
        <ul className="space-y-1 text-xs">
          {impact.affectedMembers.map(({ eater, servings }) => (
            <li key={eater.id}>
              {eater.name} · {countLabel(servings, "serving")}
            </li>
          ))}
        </ul>
      )}
      {impact.usedInRecipeCount > 0 && (
        <Disclosure
          summary={`${countLabel(impact.usedInRecipeCount, "parent recipe")} affected`}
        >
          <ul className="space-y-1">
            {impact.usedInRecipes.map(({ recipeId, name, role }) => (
              <li key={`${recipeId}:${role}`}>
                <EntityRefLink entity="recipe" data={{ id: recipeId, name }} />
                {role === "option" && (
                  <span className="ml-2 text-xs text-muted-foreground">
                    Alternative
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {delta &&
        delta.currentKcalPerUnit != null &&
        delta.deltaKcalPerUnit != null && (
          <Disclosure summary={`Estimated change per ${delta.unitLabel}`}>
            <Description size="xs">
              {formatCount(delta.currentKcalPerUnit, 1)} →{" "}
              {formatCount(delta.proposedKcalPerUnit, 1)} kcal (
              {delta.deltaKcalPerUnit > 0 ? "+" : ""}
              {formatCount(delta.deltaKcalPerUnit, 1)} kcal)
            </Description>
          </Disclosure>
        )}
      <Description size="xs">
        Diary history and pending coaching proposals recalculate. Accepted
        coaching check-in targets stay unchanged.
      </Description>
    </Stack>
  );
}
