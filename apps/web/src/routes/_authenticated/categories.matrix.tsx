import { createFileRoute } from "@tanstack/react-router";

import { CategoryMatrixPage } from "#web/route-page/finance/ui/categories-hub/category-matrix-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/categories/matrix")({
  component: CategoryMatrixPage,
  head: () => ({ meta: [{ title: pageTitle("Category matrix") }] }),
});
