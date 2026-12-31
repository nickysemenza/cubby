import type { diaryFoodEditImpactInput } from "@cubby/schemas/diary";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatRecipeBounds } from "~/entity/presentation/recipe-yield";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { formatDateSpan } from "~/lib/date-span";
import { formatCount } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

const signedKcal = (value: number) =>
  `${value > 0 ? "+" : ""}${formatCount(value, 1)}`;

export function FoodEditImpactBanner(
  input: z.input<typeof diaryFoodEditImpactInput>,
) {
  const read = useQuery(diary.foodEditImpact.queryOptions(input));
  if (read.isError)
    return <QueryError query={read} title="nutrition edit impact" />;
  const impact = read.data;
  if (!impact || (!impact.totalDirectServings && !impact.usedInRecipeCount))
    return null;
  const delta = impact.estimatedKcalDelta;
  const change = delta?.deltaKcalPerUnit;
  const changeUpper = delta?.deltaKcalPerUnitUpper;
  return (
    <Stack gap="xs" className="min-w-0 border-t border-border pt-2">
      <p className="text-sm font-medium">{SHARED_COPY.nutrition.editImpact}</p>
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
          summary={
            impact.usedInRecipes.length < impact.usedInRecipeCount
              ? `${formatCount(impact.usedInRecipes.length)} of ${formatCount(impact.usedInRecipeCount)} affected parent recipes shown`
              : `${countLabel(impact.usedInRecipeCount, "parent recipe")} affected`
          }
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
      {delta && (
        <Disclosure summary={`Estimated change per ${delta.unitLabel}`}>
          <Description size="xs">
            {delta.currentKcalPerUnit == null
              ? "Proposed "
              : `${formatRecipeBounds(delta.currentKcalPerUnit, delta.currentKcalPerUnitUpper)} → `}
            {formatRecipeBounds(
              delta.proposedKcalPerUnit,
              delta.proposedKcalPerUnitUpper,
            )}{" "}
            kcal
            {change != null &&
              ` (${signedKcal(change)}${changeUpper != null ? ` to ${signedKcal(changeUpper)}` : ""} kcal)`}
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
