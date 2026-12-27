import { shipmentSaleSeller } from "@cubby/schemas/shipment-fields";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { ShipmentsSalesPage } from "#web/route-page/shipment/ui/shipments-sales";
import { shipment } from "~/integrations/tanstack-query/generated/domains/shipment.gen";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  seller: shipmentSaleSeller.optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/shipments/sales")({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => ({ seller: search.seller }),
  loader: ({ context, deps }) => {
    void context.queryClient.prefetchQuery(shipment.sales.queryOptions(deps));
  },
  component: ShipmentsSalesPage,
  head: () => ({ meta: [{ title: pageTitle("Shipment sales") }] }),
});
