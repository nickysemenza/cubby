import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { detailSlot, named } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("shopOrder")({
  detailSlots: {
    payload: detailSlot<"shopOrder">(() =>
      named(import("./shop-order-payload"), "ShopOrderPayload"),
    ),
  },
});
