import { lazy } from "react";

import { detailSlot, named } from "~/domains/plugin-helpers";
import { captureRequest } from "~/entity/editing/editor-requests";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const catalog = () =>
  import("~/domains/product/ui/catalog/category-catalog-view");
const spending = () => import("./spending-section");

export const plugin = defineEntityWebPlugin("productCategory")({
  detailSlots: {
    catalog: implemented({
      component: lazy(() => named(catalog(), "ProductCategoryCatalogSlot")),
      // A product already filed in this category.
      create: ({ id }) => captureRequest("product", { categoryId: id }),
    }),
    "spending-classification": detailSlot<"productCategory">(
      () => named(spending(), "CategorySpending"),
      undefined,
      undefined,
      () => named(spending(), "ChangeCategorySpending"),
    ),
  },
});
