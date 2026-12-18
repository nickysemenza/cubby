import { nutritionBasis as nutritionBasisSchema } from "@cubby/schemas/nutrition";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import {
  RecipeDetailPage,
  RecipeNotFoundPage,
} from "#web/route-page/recipe/ui/pages/recipe-detail-page";
import { entityDetailFor } from "~/entity/entity-detail";
import { ensureEntityMetadata } from "~/entity/metadata";
import { DetailPagePending } from "~/entity/navigation/route-pending";
import { ensureDetailRecord } from "~/entity/routing/detail-loader";
import { shortcodeHead } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/primitives/route-error";

/**
 * Hand-written because the workflow slot's state (`view`, `scale`,
 * `nutritionBasis`, `flowLayout`, `costingGap`) and the page-level `edit`
 * mode are URL keys the generic detail route has no search schema for.
 */
const searchSchema = z.object({
  lens: z.enum(["summary", "record"]).optional().catch(undefined),
  nutritionBasis: nutritionBasisSchema.optional().catch(undefined),
  costingGap: z.boolean().optional().catch(undefined),
  edit: z.boolean().optional().catch(undefined),
  view: z.enum(["standard", "prep"]).optional().catch(undefined),
  // Scaling is purely derived/display state, kept in the URL so a scaled view is
  // shareable and printable. `scale` is the resolved factor (absent = 1×).
  scale: z.number().positive().optional().catch(undefined),
});

const searchDefaults = {
  lens: undefined,
  nutritionBasis: undefined,
  costingGap: undefined,
  edit: undefined,
  view: undefined,
  scale: undefined,
} as const;

export const Route = createFileRoute("/_authenticated/recipes/$shortcode")({
  validateSearch: searchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  loader: async ({ params, context, location }) => {
    await Promise.all([
      ensureDetailRecord(
        context.queryClient,
        entityDetailFor("recipe").queryOptions(params.shortcode),
        { entity: "recipe", shortcode: params.shortcode, href: location.href },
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
