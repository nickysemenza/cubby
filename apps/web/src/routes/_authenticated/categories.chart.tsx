import { createFileRoute } from "@tanstack/react-router";

import { CategoryChartPage } from "#web/route-page/finance/ui/categories-hub/category-chart-page";
import { categoryChartSearch } from "~/domains/finance/ui/categories-hub/category-chart-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/categories/chart")({
  validateSearch: categoryChartSearch,
  component: CategoryChartPage,
  head: () => ({ meta: [{ title: pageTitle("Category chart") }] }),
});
