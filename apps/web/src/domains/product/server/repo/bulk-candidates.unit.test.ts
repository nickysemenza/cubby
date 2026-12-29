import { expect, it } from "vite-plus/test";

import { productCandidateDedupKey } from "./bulk-candidates";

it("deduplicates identifier sets without merging distinct requests", () => {
  const a = { source: "a", externalId: "x" };
  const b = { source: "b", externalId: "y" };
  const name = "Synthetic product";
  const pairKey = productCandidateDedupKey({ name, externalIds: [a, b] });

  expect(productCandidateDedupKey({ name, externalIds: [b, a, b] })).toBe(
    pairKey,
  );
  expect(
    productCandidateDedupKey({
      name,
      externalIds: [{ source: "a", externalId: "x|b:*:y" }],
    }),
  ).not.toBe(pairKey);
});
