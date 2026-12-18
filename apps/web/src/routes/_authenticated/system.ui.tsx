import { createFileRoute } from "@tanstack/react-router";

import { UiCatalogRoutePage } from "#web/route-page/system/ui/pages/ui-catalog-route-page";
import { uiCatalogSearchSchema } from "~/domains/system/ui/ui-catalog/search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/ui")({
  validateSearch: uiCatalogSearchSchema,
  component: UiCatalogRoutePage,
  head: () => ({ meta: [{ title: pageTitle("Kitchen Sink") }] }),
});
