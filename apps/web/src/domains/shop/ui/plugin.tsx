import {
  receiptInvestigationActions,
  receiptInvestigationHeaderAction,
} from "~/domains/browser-companion/ui/receipt-investigation";
import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("shopOrder")({
  headerAction: receiptInvestigationHeaderAction("shopOrder"),
  entityActions: receiptInvestigationActions("shopOrder"),
  detailSlots: {
    payload: detailSlot<"shopOrder">(() =>
      named(import("./shop-order-payload"), "ShopOrderPayload"),
    ),
  },
});
