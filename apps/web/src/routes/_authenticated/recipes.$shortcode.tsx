import { nutritionBasis as nutritionBasisSchema } from "@cubby/schemas/nutrition";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { DetailPagePending, RouteErrorComponent } from "#web/route-chrome";
import {
  RecipeDetailPage,
  RecipeNotFoundPage,
} from "#web/route-page/recipe/ui/pages/recipe-detail-page";
import { recipeViewModes } from "~/domains/recipe/ui/recipe-views";
import { entityDetailFor } from "~/entity/entity-detail";
import { ensureEntityMetadata } from "~/entity/metadata";
import { ensureDetailRecord } from "~/entity/routing/detail-loader";
import { shortcodeHead } from "~/lib/page-title";

/**
 * Hand-written because the workflow slot's state (`view`, `scale`,
 * `nutritionBasis`, `costingGap`) and the page-level `edit`
 * mode are URL keys the generic detail route has no search schema for.
 */
const searchSchema = z.object({
  nutritionBasis: nutritionBasisSchema.optional().catch(undefined),
  costingGap: z.boolean().optional().catch(undefined),
  edit: z.boolean().optional().catch(undefined),
  // Absent opens Standard, so a bare link reads the same for everyone.
  view: z.enum(recipeViewModes).optional().catch(undefined),
  // Scaling is purely derived/display state, kept in the URL so a scaled view is
  // shareable and printable. `scale` is the resolved factor (absent = 1×).
  scale: z.number().positive().optional().catch(undefined),
});

const searchDefaults = {
  nutritionBasis: undefined,
  costingGap: undefined,
  edit: undefined,
  view: undefined,
  scale: undefined,
} as const;

export const Route = createFileRoute("/_authenticated/recipes/$shortcode")({
  validateSearch: searchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  loader: async ({ params, context, location, abortController }) => {
    await Promise.all([
      ensureDetailRecord(
        context.queryClient,
        entityDetailFor("recipe").queryOptions(params.shortcode),
        {
          entity: "recipe",
          shortcode: params.shortcode,
          href: location.href,
          signal: abortController.signal,
        },
      ),
      ensureEntityMetadata(context.queryClient, "recipe"),
    ]);
  },
  pendingComponent: DetailPagePending,
  pendingMs: 0,
  pendingMinMs: 0,
  errorComponent: RouteErrorComponent,
  notFoundComponent: RecipeNotFoundPage,
  head: shortcodeHead,
  component: RecipeDetailPage,
});
