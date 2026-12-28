import { fieldValueOf } from "@cubby/schemas/field-envelope";

import {
  receiptInvestigationActions,
  receiptInvestigationHeaderAction,
} from "~/domains/browser-companion/ui/receipt-investigation";
import { detailSlot, named } from "~/domains/plugin-helpers";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";

import { shipmentDetailFields } from "./detail-fields";

const shipmentMember: ListRenderer<"shipment"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor((row) => fieldValueOf(row.fields.purchaserId), {
        id: "purchaserId",
        enableSorting: false,
        cell: (cell) => {
          const member = cell.getValue();
          return member ? (
            <EntityRefLink entity="ledgerParty" id={member} />
          ) : (
            <span className="text-muted-foreground">Unknown</span>
          );
        },
      }),
    );
  });

export const plugin = defineEntityWebPlugin("shipment")({
  headerAction: receiptInvestigationHeaderAction("shipment"),
  entityActions: receiptInvestigationActions("shipment"),
  detailSlots: {
    tracking: detailSlot<"shipment">(() =>
      named(import("./shipment-tracking-slot"), "ShipmentTrackingSlot"),
    ),
  },
  detailFieldRenderers: {
    "shipment-order": implemented(shipmentDetailFields["shipment-order"]),
  },
  listRenderers: {
    "shipment-member": implemented(shipmentMember),
  },
});
