import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import type { PresenceFilter } from "@cubby/schemas/pagination";

import { type MappableImageRecord } from "~/server/db/helpers/transform";
import {
  type ingredient,
  type recipe,
  type recipeSection,
  type recipeSectionIngredient,
  type recipeSectionIngredientOption,
} from "~/server/db/retained-tables";

type RecipeWithRefsDB = typeof recipe.$inferSelect & {
  cookbook?: { shortcode: string; name?: string } | null;
  forkedFrom?: { shortcode: string; name: string } | null;
  defaultSubstituteIngredient?: { shortcode: string; name: string } | null;
};

/**
 * What a line or option points at: exactly one of the two is set (the tables'
 * target CHECK). Shared building block for the types below.
 */
type LineTargetDB = {
  ingredient: typeof ingredient.$inferSelect | null;
  subRecipe: RecipeWithRefsDB | null;
};

export type SectionIngredientOptionDB =
  typeof recipeSectionIngredientOption.$inferSelect & LineTargetDB;

export type SectionIngredientDB = typeof recipeSectionIngredient.$inferSelect &
  LineTargetDB & {
    options?: Array<SectionIngredientOptionDB>;
  };

export type RecipeDeepDB = RecipeWithRefsDB & {
  sections: Array<
    typeof recipeSection.$inferSelect & {
      ingredients: Array<SectionIngredientDB>;
    }
  >;
  images: Array<{
    image: MappableImageRecord;
    deletedAt?: Date | null;
  }>;
};

// Same section graph as RecipeDeepDB, but intentionally omits images. Used by
// costing/sub-recipe fetches that need recipe structure without media.
export type RecipeGraphDB = Omit<RecipeDeepDB, "images">;

export type ExistingRecipeWithSections = typeof recipe.$inferSelect & {
  sections: Array<
    typeof recipeSection.$inferSelect & {
      ingredients: Array<typeof recipeSectionIngredient.$inferSelect>;
    }
  >;
};

export interface RecipeFilters {
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  nameFilter?: string;
  tagFilters?: string | string[];
  // The tag column's "(none)" / "Has tags" sentinel. "none" is untagged —
  // null OR an empty array — and it ORs with `tagFilters` rather than
  // narrowing it.
  tagsPresenceFilter?: PresenceFilter;
  // Scope the list to one or more cookbooks. Powers the cookbook detail page;
  // a code naming no live cookbook narrows to nothing.
  cookbookId?:
    | CookbookShortcode
    | typeof UNRESOLVABLE_ENTITY_FILTER
    | Array<CookbookShortcode | typeof UNRESOLVABLE_ENTITY_FILTER>;
  // The cookbook column's "(none)" / "Has cookbook" sentinel. ORs with
  // `cookbookId` rather than narrowing it (see `tagsPresenceFilter` above).
  sourcePresenceFilter?: PresenceFilter;
  // `false` drops recipes used as an ingredient line elsewhere. Powers "what
  // can I make?", where a sub-recipe is a component, not a meal.
  subRecipe?: boolean;
  // "none" is the never-planned worklist. A live MealRecipe under a
  // soft-deleted Meal doesn't count as a plan.
  mealPresenceFilter?: PresenceFilter;
  // "none" matches recipes with no live, non-PDF image.
  imagePresenceFilter?: PresenceFilter;
  costTotalMin?: number;
  costTotalMax?: number;
  caloriesTotalMin?: number;
  caloriesTotalMax?: number;
  // No live section carries a non-empty instruction list — the
  // can't-cook-from-it worklist.
  instructionsPresenceFilter?: "has" | "none";
  // Nullable column, so the presence half matters: a NULL SourceType is a
  // legacy hand-entered recipe and must stay visible.
  sourceTypeFilter?: string | string[];
  sourceTypePresenceFilter?: "has" | "none";
  // Total elapsed time. A NULL `totalMinutes` (no printed total, or prose the
  // extractor wouldn't commit to a number for) matches neither bound.
  totalMinutesMin?: number;
  totalMinutesMax?: number;
}

import type { UNRESOLVABLE_ENTITY_FILTER } from "@cubby/schemas/values/filter";
