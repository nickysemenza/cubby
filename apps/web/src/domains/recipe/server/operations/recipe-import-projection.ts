import {
  parseShortcodeFor,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { CookbookImportItemResult } from "@cubby/schemas/import-recipe";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import type { UpsertedRecipe } from "~/domains/recipe/server/repo/crud";

type CookbookImportEvent = Readonly<
  | (Extract<CookbookImportItemResult, { ok: true }> & { id: RecipeShortcode })
  | Extract<CookbookImportItemResult, { ok: false }>
>;
export type CookbookImportProjection = {
  readonly recipeId: RecipeId;
  readonly event: CookbookImportEvent;
};

/** A committed recipe remains part of final batch effects when presentation
 * data cannot be read. */
export const projectCookbookImportEvent = async (
  sourceRecipeId: string,
  imported: UpsertedRecipe,
  hasImage: Promise<boolean>,
): Promise<CookbookImportProjection> => {
  // The read starts before projection is called. Settle it even if shortcode
  // validation fails, so no rejected read outlives the committed item.
  const [image] = await Promise.allSettled([hasImage]);
  try {
    const id = parseShortcodeFor("recipe", imported.shortcode);
    if (image.status === "rejected") throw image.reason;
    return {
      recipeId: imported.id,
      event: {
        sourceRecipeId,
        ok: true,
        id,
        hasImage: image.value,
      },
    };
  } catch (error) {
    return {
      recipeId: imported.id,
      event: { sourceRecipeId, ok: false, error: getErrorMessage(error) },
    };
  }
};
