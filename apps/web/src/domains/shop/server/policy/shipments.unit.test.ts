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

it("holds a parcel when the fulfillment and order name different variants", () => {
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
  expect(lines.has("SYNTH-TRACK-3")).toBe(false);
});

it("counts an unchanged order line once per parcel across repeated status updates", () => {
  const event = (tracking_number: string, quantity: number) => ({
    tracking_number,
    line_items: [{ id: "line-a", title: "Synthetic mug", quantity }],
  });
  const lines = shopShipmentLineItems({
    fulfillment: {
      events: [
        event("BOX1", 2),
        event("BOX1", 2),
        event("BOX2", 1),
        event("BOX2", 2),
      ],
    },
  });
  expect(lines.get("BOX1")?.map((item) => item.quantity)).toEqual([2]);
  expect(lines.has("BOX2")).toBe(false);
});

it("keeps a more precise parcel title when its variant agrees with the order", () => {
  const lines = shopShipmentLineItems({
    line_items: [{ id: "a", item: { id: VARIANT_A, title: "Mug" } }],
    fulfillment: {
      events: [
        {
          tracking_number: "BOX1",
          line_items: [
            {
              id: "a",
              title: "Blue mug",
              quantity: 1,
              item: { id: "gid://shopify/Product/99" },
              variant_id: VARIANT_A,
            },
          ],
        },
      ],
    },
  });
  expect(lines.get("BOX1")).toEqual([
    { variantId: VARIANT_A, title: "Blue mug", quantity: 1 },
  ]);
});
it("refuses duplicate source identities and conflicting variant fields without losing other parcels", () => {
  const lines = shopShipmentLineItems({
    line_items: [
      { id: "a", item: { id: VARIANT_A } },
      { id: "a", item: { id: VARIANT_B } },
    ],
    fulfillment: {
      events: [
        { tracking_number: "BOX1", line_items: [{ id: "a", quantity: 1 }] },
        {
          tracking_number: "BOX2",
          line_items: [
            {
              id: "b",
              quantity: 1,
              item: { id: VARIANT_A },
              variant_id: VARIANT_B,
            },
          ],
        },
        {
          tracking_number: "BOX3",
          line_items: [
            {
              id: "c",
              quantity: 1,
              item: { id: "gid://shopify/Product/99" },
              variant_id: VARIANT_B,
            },
          ],
        },
      ],
    },
  });
  expect([...lines.keys()]).toEqual(["BOX3"]);
  expect(lines.get("BOX3")?.[0]?.variantId).toBe(VARIANT_B);
});

it("holds a parcel when its source line has invalid metadata and a conflicting variant", () => {
  expect(
    shopShipmentLineItems({
      line_items: [
        { id: "a", quantity: { total: 0 }, item: { id: VARIANT_A } },
      ],
      fulfillment: {
        events: [
          {
            tracking_number: "BOX",
            line_items: [{ id: "a", quantity: 1, variant_id: VARIANT_B }],
          },
        ],
      },
    }).size,
  ).toBe(0);
});
