import { expect, it } from "vite-plus/test";

import { itemizePurchaseRequest } from "./purchase-itemization";

/** The bytes a claim's digest is made of. */
const claimBytes = (options: object) =>
  JSON.stringify(
    itemizePurchaseRequest.shape.order.parse({
      orderId: "TEST-1001",
      orderedAt: "2026-02-03",
      currency: "USD",
      total: 20,
      lines: [{ title: "Crew tee", ...options, quantity: 1, amount: 20 }],
      payments: [],
      tender: "not_printed",
      confidence: "high",
    }),
  );

it("gives a claim without a color or size the bytes it had before them", () => {
  const omitted = claimBytes({});
  expect(omitted).not.toMatch(/color|size/u);
  expect(claimBytes({ color: null, size: null })).toBe(omitted);
  expect(claimBytes({ color: undefined })).toBe(omitted);
});

it("gives one claim to a color and size spaced differently", () => {
  const spaced = claimBytes({ color: " Navy \n blue ", size: "US  10" });
  expect(spaced).toBe(claimBytes({ color: "Navy blue", size: "US 10" }));
  expect(spaced).not.toBe(claimBytes({}));
});
