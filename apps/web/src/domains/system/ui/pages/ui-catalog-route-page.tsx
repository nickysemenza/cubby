import { getRouteApi } from "@tanstack/react-router";

import type { UiCatalogSearch } from "~/domains/system/ui/ui-catalog/search";
import { UiCatalogPage } from "~/domains/system/ui/ui-catalog/ui-catalog-page";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/system/ui");

export function UiCatalogRoutePage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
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
