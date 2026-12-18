import { createFileRoute, notFound } from "@tanstack/react-router";

import {
  USDAFoodDetailPage,
  USDAFoodNotFoundPage,
} from "#web/route-page/usda-food/ui/pages/usda-food-detail-page";
import { DetailPagePending } from "~/entity/navigation/route-pending";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/primitives/route-error";

export const Route = createFileRoute("/_authenticated/usda/$id")({
  loader: async ({ params, context }) => {
    const data = await context.queryClient.ensureQueryData(
      usdaFood.detail.queryOptions({ id: parseInt(params.id, 10) }),
    );
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!data) throw notFound();
    return { description: data.foodInfo.description };
  },
  pendingComponent: DetailPagePending,
  pendingMs: 0,
  pendingMinMs: 0,
  errorComponent: RouteErrorComponent,
  notFoundComponent: USDAFoodNotFoundPage,
  head: ({ params, loaderData }) => ({
    meta: [
      {
        title: pageTitle(
          loaderData?.description
            ? `USDA: ${loaderData.description}`
            : `USDA ${params.id}`,
        ),
      },
    ],
  }),
  component: USDAFoodDetailPage,
});
