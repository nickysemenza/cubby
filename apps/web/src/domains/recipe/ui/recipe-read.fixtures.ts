import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type { RecipeYield } from "@cubby/schemas/recipe-shared";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";

const schema = entityFieldEnvelopeSchemas.recipe.detail;

export const servingBasisFixture = (input: {
  servings?: number | null;
  yield?: RecipeYield | null;
}) => ({
  yield: input.yield ?? null,
  fields: {
    servings: fieldValueFixture(
      schema.shape.fields.shape.servings,
      input.servings ??
        (input.yield?.unit === "servings" ? input.yield.value : null),
    ),
  },
});
