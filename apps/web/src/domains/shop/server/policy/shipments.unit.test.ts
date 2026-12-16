import { expect, it } from "vite-plus/test";

import { shopShipmentLineItems } from "./shipments";

const VARIANT_A = "gid://shopify/ProductVariant/1000000001";
const VARIANT_B = "gid://shopify/ProductVariant/1000000002";

it("resolves parcel lines that carry only an id from the order's line items", () => {
  const lines = shopShipmentLineItems({
    line_items: [
      {
        id: "line-a",
        item: { id: VARIANT_A, title: "Synthetic Mug — Blue" },
        quantity: { total: 1, fulfilled: 1 },
      },
      {
        id: "line-b",
        item: { id: VARIANT_B, title: "Synthetic Spoon" },
        quantity: { total: 2, fulfilled: 2 },
      },
    ],
    fulfillment: {
      events: [
        {
          tracking_number: "SYNTH-TRACK-1",
          line_items: [{ id: "line-a", quantity: 1 }],
        },
        {
          tracking_number: "SYNTH-TRACK-2",
          line_items: [
            { id: "line-b", quantity: 2 },
            { id: "line-missing", quantity: 1 },
          ],
        },
      ],
    },
  });
  expect(lines.get("SYNTH-TRACK-1")).toEqual([
    { variantId: VARIANT_A, title: "Synthetic Mug — Blue", quantity: 1 },
  ]);
  expect(lines.get("SYNTH-TRACK-2")).toEqual([
    { variantId: VARIANT_B, title: "Synthetic Spoon", quantity: 2 },
    { variantId: null, title: null, quantity: 1 },
  ]);
});

it("keeps a parcel line's own title and variant over the order line's", () => {
  const lines = shopShipmentLineItems({
    line_items: [
      { id: "line-a", item: { id: VARIANT_A, title: "Order Title" } },
    ],
    fulfillment: {
      events: [
        {
          tracking: { number: "SYNTH-TRACK-3" },
          line_items: [
            {
              id: "line-a",
              item: { id: VARIANT_B, title: "Parcel Title" },
              quantity: 1,
            },
          ],
        },
      ],
    },
  });
  expect(lines.get("SYNTH-TRACK-3")).toEqual([
    { variantId: VARIANT_B, title: "Parcel Title", quantity: 1 },
  ]);
});
