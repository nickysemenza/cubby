import { shipmentDetailFields } from "~/entity/display/detail-field-renderers/shipment";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { detailSlot, named } from "../plugin-helpers";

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
