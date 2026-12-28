/** The recipe page's views, in switcher order. A bare link opens the first. */
export const recipeViewModes = [
  "standard",
  "formula",
  "cook",
  "prep",
  "matrix",
] as const;

export type RecipeViewMode = (typeof recipeViewModes)[number];
