import { cookbookShortcode, recipeShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { RecipeGraphPage } from "#web/route-page/recipe/ui/pages/recipe-graph-page";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  // Branded at the route boundary so garbage ?cookbookId= values are rejected here.
  cookbookId: cookbookShortcode.optional().catch(undefined),
  hide: z.boolean().optional().catch(true),
  focus: recipeShortcode.optional().catch(undefined),
  direction: z
    .enum(["all", "upstream", "downstream"])
    .optional()
    .catch(undefined),
  grouped: z.boolean().optional().catch(undefined),
  completed: z.boolean().optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  reduce: z.boolean().optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/recipes/graph")({
  validateSearch: searchSchema,
  component: RecipeGraphPage,
  head: () => ({ meta: [{ title: pageTitle("Recipe graph") }] }),
});
