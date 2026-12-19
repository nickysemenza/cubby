import { createFileRoute } from "@tanstack/react-router";

import { CategoryTreeSheetPage } from "#web/route-page/finance/ui/categories-hub/category-tree-sheet-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/categories/")({
  component: CategoryTreeSheetPage,
  head: () => ({ meta: [{ title: pageTitle("Categories") }] }),
});
