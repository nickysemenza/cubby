import { createFileRoute, notFound } from "@tanstack/react-router";

import { DetailPagePending, RouteErrorComponent } from "#web/route-chrome";
import {
  USDAFoodDetailPage,
  USDAFoodNotFoundPage,
} from "#web/route-page/usda-food/ui/pages/usda-food-detail-page";
import { ensureEntityMetadata } from "~/entity/metadata";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { pageTitle, TITLE_SEPARATOR } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/usda/$id")({
  loader: async ({ params, context }) => {
    const id = Number(params.id);
    if (/\D/.test(params.id) || !Number.isSafeInteger(id) || id <= 0) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router notFound control flow
      throw notFound();
    }
    const [data] = await Promise.all([
      context.queryClient.ensureQueryData(usdaFood.detail.queryOptions({ id })),
      ensureEntityMetadata(context.queryClient, "usda-food"),
      ensureEntityMetadata(context.queryClient, "product"),
    ]);
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!data) throw notFound();
    return { id, description: data.foodInfo.description };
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
            ? `USDA${TITLE_SEPARATOR}${loaderData.description}`
            : `USDA ${params.id}`,
        ),
      },
    ],
  }),
  component: USDAFoodDetailPage,
});
