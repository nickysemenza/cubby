import { createFileRoute } from "@tanstack/react-router";

import { ShipmentsInsightsPage } from "#web/route-page/shipment/ui/shipments-insights";
import { shipmentsInsightsSearchSchema } from "~/domains/shipment/ui/shipments-insights-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/shipments/insights")({
  validateSearch: (raw) => shipmentsInsightsSearchSchema.parse(raw),
  component: ShipmentsInsightsPage,
  head: () => ({ meta: [{ title: pageTitle("Shipment insights") }] }),
});
