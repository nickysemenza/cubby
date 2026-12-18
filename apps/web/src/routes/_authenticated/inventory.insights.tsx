import { createFileRoute } from "@tanstack/react-router";

import { InventoryInsightsPage } from "#web/route-page/inventory/ui/inventory-insights";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/inventory/insights")({
  component: InventoryInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Inventory insights") }] }),
});
