import {
  createFileRoute,
  notFound,
  stripSearchParams,
} from "@tanstack/react-router";

import { DetailPagePending, RouteErrorComponent } from "#web/route-chrome";
import { RecipeExportPage } from "#web/route-page/recipe/ui/pages/recipe-export-page";
import { entityDetailFor } from "~/entity/entity-detail";
import { pageTitle } from "~/lib/page-title";

import { recipeExportSearchSchema } from "./-recipe-export-search";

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
  loader: async ({ params, context }) => {
    const data = await context.queryClient.ensureQueryData(
      entityDetailFor("recipe").queryOptions(params.shortcode),
    );
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!data) throw notFound();
  },
  pendingComponent: DetailPagePending,
  errorComponent: RouteErrorComponent,
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`${params.shortcode} — export`) }],
  }),
  component: RecipeExportPage,
});
