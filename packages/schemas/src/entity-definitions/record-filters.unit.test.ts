import { expect, it } from "vite-plus/test";

import { productFilters } from "./00-product/filters";
import wishlistItemEntity from "./35-wishlistItem.entity";

it("uses strict signs for fractional inventory presets", () => {
  const quantity = productFilters.descriptors.find(
    (d) => d.columnId === "ledgerExpectedQuantity",
  );
  expect(quantity).toMatchObject({
    options: expect.arrayContaining(
      ["negative", "positive"].map((value) =>
        expect.objectContaining({
          value,
          expand: { expectedQuantitySignFilter: value },
        }),
      ),
    ),
  });
});

it("hides purchased items in both open wishlist views", () => {
  const views = wishlistItemEntity.presentation.list?.savedViews;
  for (const id of ["wanted", "by-tag"]) {
    expect(views?.find((view) => view.id === id)?.filters).toContainEqual({
      id: "effectiveBought",
      value: "false",
    });
  }
});
