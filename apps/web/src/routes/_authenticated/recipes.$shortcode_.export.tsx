import { nutritionBasis } from "@cubby/schemas/nutrition";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { DetailPagePending } from "#web/route-chrome";
import { RecipeNotFoundPage } from "#web/route-page/recipe/ui/pages/recipe-detail-page";
import { RecipeExportPage } from "#web/route-page/recipe/ui/pages/recipe-export-page";
import { entityDetailFor } from "~/entity/entity-detail";
import { ensureDetailRecord } from "~/entity/routing/detail-loader";
import { pageTitle, TITLE_SEPARATOR } from "~/lib/page-title";

const recipeExportSearchSchema = z.object({
  format: z.enum(["prep", "matrix"]).optional().catch(undefined),
  scale: z.number().positive().optional().catch(undefined),
  nutritionBasis: nutritionBasis.optional().catch(undefined),
});

const searchDefaults = {
  format: undefined,
  scale: undefined,
  nutritionBasis: undefined,
} as const;

export const Route = createFileRoute(
  "/_authenticated/recipes/$shortcode_/export",
)({
  validateSearch: recipeExportSearchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  loader: async ({ params, context, location, abortController }) => {
    await ensureDetailRecord(
      context.queryClient,
      entityDetailFor("recipe").queryOptions(params.shortcode),
      {
        entity: "recipe",
        shortcode: params.shortcode,
        href: location.href,
        signal: abortController.signal,
      },
    );
  },
  pendingComponent: DetailPagePending,
  pendingMs: 0,
  pendingMinMs: 0,
  notFoundComponent: RecipeNotFoundPage,
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`${params.shortcode}${TITLE_SEPARATOR}Export`) }],
  }),
  component: RecipeExportPage,
});
