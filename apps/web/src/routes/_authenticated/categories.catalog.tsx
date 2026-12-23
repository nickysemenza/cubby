import { createFileRoute } from "@tanstack/react-router";

import { CatalogHomePage } from "#web/route-page/product/ui/catalog/catalog-home-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/categories/catalog")({
  component: CatalogHomePage,
  head: () => ({ meta: [{ title: pageTitle("Catalog") }] }),
});
