import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { InventoryInsights } from "~/features/inventory/inventory-insights";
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
