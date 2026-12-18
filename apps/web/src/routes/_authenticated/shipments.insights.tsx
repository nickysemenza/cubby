import { createFileRoute } from "@tanstack/react-router";

import { ShipmentsInsightsPage } from "#web/route-page/shipment/ui/shipments-insights";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/shipments/insights")({
  component: ShipmentsInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Shipment insights") }] }),
});
