import { createFileRoute } from "@tanstack/react-router";

import { ShipmentsInsights } from "#web/route-page/shipment/ui/shipments-insights";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/shipments/insights")({
  component: ShipmentsInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Shipment insights") }] }),
});

function ShipmentsInsightsPage() {
  return (
    <Page variant="list" title="Shipment insights" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <ShipmentsInsights />
      </div>
    </Page>
  );
}
