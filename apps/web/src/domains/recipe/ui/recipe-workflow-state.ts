import type { ReportSetting } from "@cubby/schemas/entity-report";
import type { NutritionBasis } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMatch, useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";

import type { RecipeViewMode } from "./recipe-views";

type RecipeOut = DetailRecordOf<"recipe">;

interface RecipeWorkflowSearch {
  costingGap?: boolean;
  view?: RecipeViewMode;
  scale?: number;
  nutritionBasis?: NutritionBasis;
}

interface RecipeWorkflowEntry {
  /** Make, use the jar, or swap: one entry per recipe line that isn't at its default. */
  decisions: RecipeDecisions;
  /** View and scale off the recipe's own route, where the URL is another page's. */
  local: RecipeWorkflowSearch;
}

const EMPTY_ENTRY: RecipeWorkflowEntry = { decisions: {}, local: {} };

/**
 * One entry per recipe for this visit to the app. The method, the nutrition
 * beside it, the header's Add to meal and the print sheet are drawn in
 * different places, and each must use the choices the member made.
 */
const entries = new Map<string, RecipeWorkflowEntry>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const patchEntry = (
  recipeId: string,
  patch:
    | Partial<RecipeWorkflowEntry>
    | ((current: RecipeWorkflowEntry) => Partial<RecipeWorkflowEntry>),
) => {
  const current = entries.get(recipeId) ?? EMPTY_ENTRY;
  entries.set(recipeId, {
    ...current,
    ...(typeof patch === "function" ? patch(current) : patch),
  });
  for (const listener of listeners) listener();
};

/** Forget the view and scale of a recipe shown beside a list; keep its choices. */
export const clearLocalRecipeView = (recipeId: string) => {
  if (entries.has(recipeId)) patchEntry(recipeId, { local: {} });
};

/** The member's line choices, without any whose line has since been removed. */
export function useRecipeDecisions(recipe: RecipeOut) {
  const { decisions: saved } = useSyncExternalStore(
    subscribe,
    () => entries.get(recipe.id) ?? EMPTY_ENTRY,
    () => EMPTY_ENTRY,
  );
  const decisions = useMemo(() => {
    const paths = Object.entries(saved);
    if (paths.length === 0) return saved;
    const lines = new Set(
      recipe.sections.flatMap((section) =>
        section.ingredients.map((line): string => line.id),
      ),
    );
    const live = paths.filter(([path]) => lines.has(path.split("/", 1)[0]!));
    return live.length === paths.length ? saved : Object.fromEntries(live);
  }, [saved, recipe.sections]);
  const setDecisions = useCallback(
    (next: RecipeDecisions | ((current: RecipeDecisions) => RecipeDecisions)) =>
      patchEntry(recipe.id, (current) => ({
        decisions: typeof next === "function" ? next(current.decisions) : next,
      })),
    [recipe.id],
  );
  return { decisions, setDecisions };
}

/** View, scale and basis: from the URL on the recipe's own page, else kept here. */
function useRecipeSearch(recipeId: string) {
  const routed = useMatch({
    from: "/_authenticated/recipes/$shortcode",
    shouldThrow: false,
    // An inspector can show a second recipe over this page.
    select: ({ params, search }): RecipeWorkflowSearch | null =>
      params.shortcode === recipeId
        ? {
            costingGap: search.costingGap,
            view: search.view,
            scale: search.scale,
            nutritionBasis: search.nutritionBasis,
          }
        : null,
  });
  const { local } = useSyncExternalStore(
    subscribe,
    () => entries.get(recipeId) ?? EMPTY_ENTRY,
    () => EMPTY_ENTRY,
  );
  return { routed: routed ?? null, local };
}

/**
 * What the pantry and cost reports answer for, so every figure on the page is
 * for the same batch. Unset for the recipe as written.
 */
export function useRecipeReportSetting(
  recipe: RecipeOut,
): ReportSetting | undefined {
  const { routed, local } = useRecipeSearch(recipe.id);
  const { decisions } = useRecipeDecisions(recipe);
  const { scale = 1 } = routed ?? local;
  const chosen = Object.keys(decisions).length > 0;
  if (scale === 1 && !chosen) return undefined;
  return {
    scale: scale === 1 ? undefined : scale,
    decisions: chosen ? decisions : undefined,
  };
}

/**
 * The recipe's one view, scale, nutrition basis and set of line choices. On
 * the recipe's own page all but the choices live in the URL, so a link opens
 * the same way for everyone.
 */
export function useRecipeWorkflow(recipe: RecipeOut) {
  const { routed, local } = useRecipeSearch(recipe.id);
  const { decisions, setDecisions } = useRecipeDecisions(recipe);
  const navigate = useNavigate({ from: "/recipes/$shortcode" });
  const update = (patch: RecipeWorkflowSearch, replace?: boolean) => {
    if (!routed) {
      patchEntry(recipe.id, (current) => ({
        local: { ...current.local, ...patch },
      }));
      return;
    }
    void navigate({
      to: ".",
      search: (previous: RecipeWorkflowSearch) => ({ ...previous, ...patch }),
      // The hash holds the open tab.
      hash: true,
      replace,
      resetScroll: false,
    });
  };
  const {
    costingGap = false,
    view = "standard",
    scale = 1,
    nutritionBasis = "whole",
  } = routed ?? local;
  return {
    costingGap,
    view,
    scale,
    nutritionBasis,
    decisions,
    setDecisions,
    // Defaults stay out of the URL so links stay clean.
    setView: (next: RecipeViewMode) =>
      update({ view: next === "standard" ? undefined : next }),
    setScale: (next: number) =>
      update({ scale: next === 1 ? undefined : next }),
    setNutritionBasis: (next: NutritionBasis) =>
      update({ nutritionBasis: next === "whole" ? undefined : next }),
    setCostingGapOpen: (open: boolean) =>
      update({ costingGap: open ? true : undefined }, !open),
  };
}
