import type { WIngredient, WRecipeYield } from "@cubby/recipebridge";
import { sanitizeSectionName } from "@cubby/schemas/codec";
import type { CookbookRecipe } from "@cubby/schemas/cookbook";
import { type RecipeCreateInput } from "@cubby/schemas/entities/recipe";
import {
  composeNotesMarkdown,
  type ImportRecipe,
} from "@cubby/schemas/import-recipe";
import {
  type RecipeYield,
  recipeYieldSchema,
  type YieldAmount,
} from "@cubby/schemas/recipe-shared";
import type { ReadonlyDeep } from "type-fest";
import { z } from "zod";

import { normalizeRecipeName } from "~/lib/recipe-normalization";
import { recipeYieldServingBounds } from "~/lib/recipe-servings";
import { wasm } from "~/lib/wasm";

type NormalizedImportSection = {
  name: string | null;
  ingredients: string[];
  parsedIngredients?: WIngredient[];
  instructions: { instruction: string }[];
};

type NormalizedImportRecipe = {
  name: string;
  meta: RecipeCreateInput["meta"];
  yield: NonNullable<RecipeCreateInput["yield"]> | null;
  servings: NonNullable<RecipeCreateInput["servings"]> | null;
  tags: string[] | null;
  notes: string | null;
  sections: NormalizedImportSection[];
};

type NormalizedImportYield = Pick<
  NormalizedImportRecipe,
  "yield" | "servings"
> & { servingsFromYield: NormalizedImportRecipe["servings"] };

const importRecipeUrl = (url: string | undefined): string | null =>
  /^https?:\/\//i.test(url ?? "") ? (url ?? null) : null;

/**
 * Project a WASM `WRecipeYield` (raw text, equivalents with singular count nouns,
 * servings range) onto the persisted v2 `RecipeYield` schema.
 */
export const wRecipeYieldToRecipeYield = (
  w: ReadonlyDeep<WRecipeYield> | null | undefined,
): RecipeYield | null => {
  if (!w) return null;
  const equivalents: YieldAmount[] = (w.equivalents ?? []).flatMap((eq) => {
    const unit = eq.unit.trim();
    // A unit with no letters is a clipped dimension, not a count noun: the
    // parser reads "8 7-" (from a line-broken "8 7-inch tortillas") as 8 "7-".
    if (!Number.isFinite(eq.value) || eq.value <= 0 || !/\p{L}/u.test(unit)) {
      return [];
    }
    const upperValue =
      eq.upper_value !== undefined &&
      Number.isFinite(eq.upper_value) &&
      eq.upper_value > eq.value
        ? eq.upper_value
        : undefined;
    return [
      {
        value: eq.value,
        unit,
        ...(upperValue !== undefined ? { upperValue } : {}),
        unitKind: eq.unit_kind,
      },
    ];
  });

  const servings =
    w.servings && Number.isInteger(w.servings.min) && w.servings.min > 0
      ? {
          min: w.servings.min,
          ...(w.servings.max !== undefined &&
          Number.isInteger(w.servings.max) &&
          w.servings.max >= w.servings.min
            ? { max: w.servings.max }
            : {}),
        }
      : undefined;

  // Prefer the first concrete count/weight/volume/batch equivalent as the
  // primary yield measure; fall back to servings when only servings were stated.
  const primary =
    equivalents.find((eq) => eq.unitKind !== "serving") ??
    equivalents[0] ??
    (servings
      ? {
          value: servings.min,
          unit: "serving",
          ...(servings.max !== undefined && servings.max > servings.min
            ? { upperValue: servings.max }
            : {}),
          unitKind: "serving" as const,
        }
      : undefined);

  if (!primary) return null;

  const raw = w.raw.trim();
  return recipeYieldSchema.parse({
    value: primary.value,
    unit: primary.unit,
    ...(primary.upperValue !== undefined
      ? { upperValue: primary.upperValue }
      : {}),
    ...(raw.length > 0 ? { raw } : {}),
    ...(equivalents.length > 0 ? { equivalents } : {}),
    ...(servings ? { servings } : {}),
  });
};

/**
 * The importers' snake_cased `meta` (a verbatim mirror of the Rust
 * `recipe_types::RecipeMeta` JSON) → the persisted camelCased `meta`. Prose
 * strings and minute counts are carried independently on purpose: the extractors
 * fill a string without a count whenever the printed time is a range or an
 * open-ended phrase, and dropping the string in that case would lose the only
 * thing the source actually said.
 */
const normalizeImportMeta = (
  recipe: ImportRecipe,
): RecipeCreateInput["meta"] => {
  const equipment = recipe.meta.equipment?.filter((line) => line.trim() !== "");
  return {
    url: importRecipeUrl(recipe.url),
    times: normalizeImportTimes(recipe.meta.times),
    equipment: equipment && equipment.length > 0 ? equipment : null,
    page: recipe.meta.page ?? null,
  };
};

/** The notes markdown for a cookbook recipe: headnote, then labelled notes. */
export const cookbookRecipeNotes = (item: CookbookRecipe): string | null =>
  composeNotesMarkdown(
    item.meta.description.join("\n\n"),
    item.notes.map((note) =>
      note.label ? `**${note.label}** ${note.text}` : note.text,
    ),
  );

export const normalizeImportTimes = (
  times: ImportRecipe["meta"]["times"] | CookbookRecipe["meta"]["times"],
): NonNullable<RecipeCreateInput["meta"]>["times"] => ({
  active: times?.active ?? null,
  total: times?.total ?? null,
  prep: times?.prep ?? null,
  cook: times?.cook ?? null,
  activeMinutes: times?.active_minutes ?? null,
  totalMinutes: times?.total_minutes ?? null,
  prepMinutes: times?.prep_minutes ?? null,
  cookMinutes: times?.cook_minutes ?? null,
});

export const normalizeImportYield = (
  recipeYield: ImportRecipe["meta"]["recipe_yield"] | null,
): Omit<NormalizedImportYield, "servings"> => {
  const stringYield = z.string().safeParse(recipeYield);
  if (stringYield.success) {
    const parsed = wasm.parse_yield(stringYield.data);
    const structured = wRecipeYieldToRecipeYield(parsed.recipe_yield);
    return {
      yield: structured,
      servingsFromYield: exactServingsFromYield(structured),
    };
  }

  if (recipeYield == null) {
    return {
      yield: null,
      servingsFromYield: null,
    };
  }

  const parsedYield = recipeYieldSchema.parse(recipeYield);
  return {
    yield: parsedYield,
    servingsFromYield: exactServingsFromYield(parsedYield),
  };
};

const exactServingsFromYield = (yieldAmount: RecipeYield | null) => {
  const bounds = recipeYieldServingBounds(yieldAmount);
  return bounds && bounds.upper == null && Number.isInteger(bounds.lower)
    ? bounds.lower
    : null;
};

export const normalizeImportRecipe = (
  recipe: ImportRecipe,
  tags?: string[] | null,
): NormalizedImportRecipe => {
  const parsedYield = normalizeImportYield(recipe.meta.recipe_yield);
  const normalizedTags = tags && tags.length > 0 ? tags : null;

  return {
    name: normalizeRecipeName(recipe.meta.title),
    meta: normalizeImportMeta(recipe),
    yield: parsedYield.yield,
    servings: recipe.servings ?? parsedYield.servingsFromYield,
    tags: normalizedTags,
    notes: composeNotesMarkdown(recipe.meta.description, recipe.meta.notes),
    sections: recipe.sections.map((section) => ({
      name: sanitizeSectionName(section.name),
      ingredients: section.ingredients,
      parsedIngredients: section.parsedIngredients,
      instructions: section.instructions.map((instruction) => ({
        instruction,
      })),
    })),
  };
};
