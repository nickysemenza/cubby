import { recipeServingsForRead } from "@cubby/schemas/recipe-shared";

import { ServingYieldWarnings } from "~/domains/meal/ui/meal-nutrition";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { recipeYieldGrams } from "~/lib/preparation-yield";
import { servingYieldWarnings } from "~/lib/serving-yield-warnings";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function RecipeLineage({
  recipe,
}: {
  recipe: DetailRecordOf<"recipe">;
}) {
  const warnings = servingYieldWarnings({
    servings: recipeServingsForRead(recipe),
    yieldGrams: recipeYieldGrams(recipe.yield ?? null),
  });
  const { variants, forkedFromRecipeId, forkedFromRecipeName } = recipe;
  if (!variants?.length && !forkedFromRecipeId && !warnings.length) return null;
  return (
    <Stack gap="xs" className="print:hidden">
      {forkedFromRecipeId && (
        <Row gap="xs" align="center" wrap>
          <span className="text-xs font-medium text-muted-foreground">
            Forked from
          </span>
          <EntityRefLink
            entity="recipe"
            data={{
              id: forkedFromRecipeId,
              name: forkedFromRecipeName ?? "Source recipe",
            }}
          />
        </Row>
      )}
      {!!variants?.length && (
        <Row gap="xs" align="center" wrap>
          <span className="text-xs font-medium text-muted-foreground">
            Variants
          </span>
          {variants.map((variant) => (
            <EntityRefLink key={variant.id} entity="recipe" data={variant} />
          ))}
        </Row>
      )}
      <ServingYieldWarnings warnings={warnings} />
    </Stack>
  );
}
