import { useQuery } from "@tanstack/react-query";

import { Page } from "~/entity/page/page";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";

import { CatalogHomeSections } from "./catalog-category-tiles";

export function CatalogHomePage() {
  const homeQuery = useQuery(productOperations.catalogHome.queryOptions());

  return (
    <Page variant="list" title="Catalog" layout="full">
      <div className="mx-auto w-full max-w-7xl px-4 py-4 md:px-6">
        {homeQuery.isPending ? (
          <ListLoadingSkeleton label="Loading catalog…" />
        ) : homeQuery.isError ? (
          <ErrorDisplay
            title="catalog"
            error={homeQuery.error}
            onRetry={() => void homeQuery.refetch()}
          />
        ) : (
          <CatalogHomeSections
            categories={homeQuery.data.categories}
            headingAs="h2"
          />
        )}
      </div>
    </Page>
  );
}
