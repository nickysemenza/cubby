import { defineEntityWebPlugin } from "~/entity/plugin-types";

import { detailSlot, named } from "../plugin-helpers";

export const plugin = defineEntityWebPlugin("productCategory")({
  detailSlots: {
    "spending-classification": detailSlot<"productCategory">(() =>
      named(
        import("../finance/spending-classification-review"),
        "ProductCategoryClassification",
      ),
    ),
  },
});
