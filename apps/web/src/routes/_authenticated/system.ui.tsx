import { createFileRoute } from "@tanstack/react-router";

import {
  type UiCatalogSearch,
  uiCatalogSearchSchema,
} from "~/domains/system/ui/ui-catalog/search";
import { UiCatalogPage } from "~/domains/system/ui/ui-catalog/ui-catalog-page";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/ui")({
  validateSearch: uiCatalogSearchSchema,
  component: UiCatalogRoute,
  head: () => ({ meta: [{ title: pageTitle("Kitchen Sink") }] }),
});

function UiCatalogRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Page
      variant="list"
      title="Kitchen Sink"
      layout="full"
      bodyGutter="standard"
    >
      <UiCatalogPage
        search={search}
        onSearchChange={(patch: Partial<UiCatalogSearch>) =>
          void navigate({
            replace: true,
            resetScroll: false,
            search: (previous) => ({ ...previous, ...patch }),
          })
        }
      />
    </Page>
  );
}
