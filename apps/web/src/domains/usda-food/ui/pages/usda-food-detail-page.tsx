import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Link, notFound } from "@tanstack/react-router";

import { USDAFoodDetail } from "~/domains/usda-food/ui/usda-food-detail";
import { Page } from "~/entity/page/page";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";

const route = getRouteApi("/_authenticated/usda/$id");

export function USDAFoodNotFoundPage() {
  return (
    <Page variant="list" title="USDA food not found" entity="usda-food">
      <EmptyState
        size="page"
        description="This USDA food record is not available in Cubby."
        action={
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link to="/usda" />}
          >
            Browse USDA foods
          </Button>
        }
      >
        USDA food not found
      </EmptyState>
    </Page>
  );
}

export function USDAFoodDetailPage() {
  const { id } = route.useParams();
  const numericId = parseInt(id, 10);

  const { data: food } = useSuspenseQuery(
    usdaFood.detail.queryOptions({ id: numericId }),
  );

  // Loader throws notFound() for null — guaranteed non-null at runtime
  // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router notFound control flow
  if (!food) throw notFound();

  return <USDAFoodDetail id={numericId} food={food} />;
}
