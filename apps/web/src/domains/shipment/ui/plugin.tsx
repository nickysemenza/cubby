import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { shipmentDetailFields } from "./detail-fields";

export const plugin = defineEntityWebPlugin("shipment")({
  detailSlots: {
    tracking: detailSlot<"shipment">(() =>
      named(import("./shipment-tracking-slot"), "ShipmentTrackingSlot"),
    ),
  },
  detailFieldRenderers: {
    "shipment-order": implemented(shipmentDetailFields["shipment-order"]),
  },
});
