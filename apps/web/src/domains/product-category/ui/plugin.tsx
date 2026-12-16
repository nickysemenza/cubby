import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("productCategory")({
  detailSlots: {
    "spending-classification": detailSlot<"productCategory">(() =>
      named(
        import("~/domains/finance/ui/spending-classification-review"),
        "ProductCategoryClassification",
      ),
    ),
  },
});
