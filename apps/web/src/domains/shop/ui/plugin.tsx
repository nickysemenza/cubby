import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("shopOrder")({
  detailSlots: {
    payload: detailSlot<"shopOrder">(() =>
      named(import("./shop-order-payload"), "ShopOrderPayload"),
    ),
  },
});
