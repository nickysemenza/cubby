import { createFileRoute } from "@tanstack/react-router";

import { InventoryInsights } from "#web/route-page/inventory/ui/inventory-insights";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/inventory/insights")({
  component: InventoryInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Inventory insights") }] }),
});

function InventoryInsightsPage() {
  return (
    <Page variant="list" title="Inventory insights" layout="full">
      <InventoryInsights />
    </Page>
  );
}
