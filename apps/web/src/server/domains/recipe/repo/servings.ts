import type { FieldResolutions } from "@cubby/schemas/field-resolution";
import { resolveRecipeServingValue } from "@cubby/schemas/recipe-shared";
import { sql, type SQL } from "drizzle-orm";

/**
 * `resolveRecipeServingValue` for a `Recipe` row alias: the effective servings
 * that list sorts and reset previews read.
 */
export const effectiveRecipeServingsSql = (alias: string): SQL => {
  const row = sql.identifier(alias);
  return sql`COALESCE(${row}."servings"::double precision,
    CASE WHEN ${row}."yield" ->> 'unit' = 'servings'
      THEN (${row}."yield" ->> 'value')::double precision END)`;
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
