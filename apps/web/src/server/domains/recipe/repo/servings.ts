import type { FieldResolutions } from "@cubby/schemas/field-resolution";
import { yieldUnitKindSchema } from "@cubby/schemas/recipe-shared";
import { sql, type SQL } from "drizzle-orm";

import { resolveRecipeServingValue } from "~/lib/recipe-servings";

/**
 * `resolveRecipeServingValue` for a `Recipe` row alias: the effective servings
 * that list sorts and reset previews read.
 */
export const effectiveRecipeServingsSql = (alias: string): SQL => {
  const row = sql.identifier(alias);
  return sql`COALESCE(${row}."servings"::double precision,
    (${row}."yield" #>> '{servings,min}')::double precision,
    CASE WHEN ${row}."yield" ->> 'unit' IN (${yieldUnitKindSchema.enum.serving},'servings')
      THEN (${row}."yield" ->> 'value')::double precision END,
    (jsonb_path_query_first(${row}."yield", '$.equivalents[*] ? (@.unit == "serving" || @.unit == "servings")') ->> 'value')::double precision)`;
};

export const resolveRecipeServings = (
  recipe: Parameters<typeof resolveRecipeServingValue>[0],
): FieldResolutions => {
  const storedValue = recipe.servings ?? null;
  const fallbackValue = resolveRecipeServingValue({
    ...recipe,
    servings: null,
  });
  const value = resolveRecipeServingValue(recipe);
  return {
    servings: {
      mode: storedValue === null ? "inherit" : "explicit",
      storedValue,
      value,
      fallbackValue,
      source:
        storedValue !== null
          ? "Explicit servings"
          : fallbackValue !== null
            ? "Recipe yield"
            : "No serving yield",
      sourceEntity: null,
      matchesFallback: value === fallbackValue,
      canReset: storedValue !== null,
    },
  };
};
