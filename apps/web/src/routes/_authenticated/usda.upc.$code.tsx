import { createFileRoute } from "@tanstack/react-router";

import { DetailPagePending, RouteErrorComponent } from "#web/route-chrome";
import { USDAFoodNotFoundPage } from "#web/route-page/usda-food/ui/pages/usda-food-detail-page";
import { USDAUPCLookupPage } from "#web/route-page/usda-food/ui/pages/usda-list-pages";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/usda/upc/$code")({
  pendingComponent: DetailPagePending,
  pendingMs: 0,
  pendingMinMs: 0,
  errorComponent: RouteErrorComponent,
  notFoundComponent: USDAFoodNotFoundPage,
  head: ({ params }) => ({
    meta: [{ title: pageTitle(`USDA UPC ${params.code}`) }],
  }),
  component: USDAUPCLookupPage,
});
