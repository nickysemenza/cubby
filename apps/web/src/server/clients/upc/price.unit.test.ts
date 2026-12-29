import { expect, it, vi } from "vite-plus/test";

import { extractBestPrice } from "./price";

it("excludes foreign offers and uses the item currency for unmarked prices", async () => {
  const decide = vi.fn(async () => "comparable" as const);
  const price = await extractBestPrice(
    [
      { title: "Synthetic foreign", price: 90, currency: "CAD" },
      { title: "Synthetic inherited", price: 80 },
      { title: "Synthetic domestic", price: 5, currency: " usd " },
    ],
    "Synthetic item",
    decide,
    "CAD",
  );
  expect(price).toBe(5);
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    itemTitle: "Synthetic item",
    offerTitle: "Synthetic domestic",
  });
});

it("keeps prices from sparse USD listings", async () => {
  await expect(
    extractBestPrice(
      [{ title: "Synthetic offer", price: 5 }],
      "Synthetic item",
      async () => "comparable",
    ),
  ).resolves.toBe(5);
});
