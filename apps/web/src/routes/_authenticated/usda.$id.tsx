import { createFileRoute, notFound } from "@tanstack/react-router";

import { DetailPagePending } from "~/entity/navigation/route-pending";
import {
  USDAFoodDetailPage,
  USDAFoodNotFoundPage,
} from "~/features/usda-food/pages/usda-food-detail-page";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/primitives/route-error";

export const Route = createFileRoute("/_authenticated/usda/$id")({
  loader: async ({ params, context }) => {
    const data = await context.queryClient.ensureQueryData(
      usdaFood.detail.queryOptions({ id: parseInt(params.id, 10) }),
    );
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
