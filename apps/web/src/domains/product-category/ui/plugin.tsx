import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

export const plugin = defineEntityWebPlugin("productCategory")({
  detailSlots: {
    catalog: detailSlot<"productCategory">(
      () =>
        named(
          import("~/domains/product/ui/catalog/category-catalog-view"),
          "ProductCategoryCatalogSlot",
        ),
      undefined,
      "Catalog",
    ),
    "spending-classification": detailSlot<"productCategory">(() =>
      named(
        import("~/domains/finance/ui/spending-classification-review"),
        "ProductCategoryClassification",
      ),
    ),
  },
});
