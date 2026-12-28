import { detailSlot, named } from "~/domains/plugin-helpers";
import { defineEntityWebPlugin } from "~/entity/plugin-types";

const catalog = () =>
  import("~/domains/product/ui/catalog/category-catalog-view");
const spending = () => import("./spending-section");

export const plugin = defineEntityWebPlugin("productCategory")({
  detailSlots: {
    catalog: detailSlot<"productCategory">(
      () => named(catalog(), "ProductCategoryCatalogSlot"),
      undefined,
      undefined,
      () => named(catalog(), "ProductCategoryCatalogAction"),
    ),
    "spending-classification": detailSlot<"productCategory">(
      () => named(spending(), "CategorySpending"),
      undefined,
      undefined,
      () => named(spending(), "ChangeCategorySpending"),
    ),
  },
});
