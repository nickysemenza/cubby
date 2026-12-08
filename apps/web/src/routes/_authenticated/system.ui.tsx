import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import {
  type UiCatalogSearch,
  uiCatalogSearchSchema,
} from "~/features/system/ui-catalog/search";
import { UiCatalogPage } from "~/features/system/ui-catalog/ui-catalog-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/ui")({
  validateSearch: uiCatalogSearchSchema,
  component: UiCatalogRoute,
  head: () => ({ meta: [{ title: pageTitle("Design system") }] }),
});

function UiCatalogRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Page variant="list" listChrome="workbench" title="Design system">
      <UiCatalogPage
        search={search}
        onSearchChange={(patch: Partial<UiCatalogSearch>) =>
          void navigate({
            replace: true,
            search: (previous) => ({ ...previous, ...patch }),
          })
        }
      />
    </Page>
  );
}
