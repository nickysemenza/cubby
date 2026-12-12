/** Synthetic photo <-> purchase duplicate pairs: keeper choice and card identity. */
import { describe, expect, it } from "vite-plus/test";

import {
  chooseDuplicateKeeper,
  isReviewQuestionPair,
  productPairDedupeKey,
} from "~/server/domains/product/operations/converge-duplicates";

const BRAND = "00000000-0000-4000-8000-0000000000b1";
const CATEGORY = "00000000-0000-4000-8000-0000000000c1";

const side = (
  name: string,
  fields: { brandId?: string; categoryId?: string; model?: string } = {},
) => ({
  name,
  brandId: fields.brandId ?? null,
  categoryId: fields.categoryId ?? null,
  model: fields.model ?? null,
});

describe("chooseDuplicateKeeper", () => {
  it("keeps the purchase Product by default", () => {
    const photo = side("photo");
    const purchase = side("purchase");
    expect(chooseDuplicateKeeper(photo, purchase)).toEqual({
      keep: purchase,
      lose: photo,
    });
  });

  it("keeps a branded photo Product over a brandless purchase Product", () => {
    const photo = side("photo", { brandId: BRAND });
    const purchase = side("purchase");
    expect(chooseDuplicateKeeper(photo, purchase).keep).toBe(photo);
  });

  it("keeps a photo Product with category and model over a brandless purchase", () => {
    const photo = side("photo", { categoryId: CATEGORY, model: "RIDGE-AR" });
    expect(chooseDuplicateKeeper(photo, side("purchase")).keep).toBe(photo);
    // A category alone is not curated identity.
    const thin = side("photo", { categoryId: CATEGORY });
    expect(chooseDuplicateKeeper(thin, side("purchase")).keep.name).toBe(
      "purchase",
    );
  });

  it("keeps the purchase Product once it carries a Brand", () => {
    const photo = side("photo", { brandId: BRAND });
    const purchase = side("purchase", { brandId: BRAND });
    expect(chooseDuplicateKeeper(photo, purchase).keep).toBe(purchase);
  });
});

describe("productPairDedupeKey", () => {
  it("names one card per unordered pair, shared with research duplicates", () => {
    const a = "00000000-0000-4000-8000-00000000000a";
    const b = "00000000-0000-4000-8000-00000000000b";
    expect(productPairDedupeKey(a, b)).toBe(productPairDedupeKey(b, a));
    expect(productPairDedupeKey(a, b)).toContain(`product:${a}|product:${b}`);
  });
});

describe("isReviewQuestionPair", () => {
  it("opens review cards only for inferred matches and multi-rival proven ties", () => {
    expect(isReviewQuestionPair({ evaluation: { proofTier: "proven" } })).toBe(
      true,
    );
    expect(
      isReviewQuestionPair({ evaluation: { proofTier: "inferred" } }),
    ).toBe(true);
    expect(
      isReviewQuestionPair({ evaluation: { proofTier: "candidate" } }),
    ).toBe(false);
    expect(isReviewQuestionPair({ evaluation: { proofTier: "none" } })).toBe(
      false,
    );
  });
});
