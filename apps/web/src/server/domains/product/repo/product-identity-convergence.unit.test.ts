import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vitest";

import {
  CONVERGENCE_VISUAL_AUTO_THRESHOLD,
  compareNormalizedColor,
  compareNormalizedSize,
  decideProductConvergence,
  evaluateProductIdentityConvergence,
  extractColorFromText,
  extractSizeFromText,
  findDuplicatePairsFromCatalog,
  normalizeColorValue,
  normalizeSizeValue,
  type CatalogConvergenceProduct,
} from "./product-identity-convergence";

const BRAND_RUNNER = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000101",
);
const BRAND_OTHER = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000102",
);
const SELLER_MULTI = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000199",
);
const CAT_SHOES = parseEntityId(
  "productCategory",
  "00000000-0000-4000-8000-000000000201",
);
const CAT_JACKETS = parseEntityId(
  "productCategory",
  "00000000-0000-4000-8000-000000000202",
);

const makeCatalogProduct = (
  overrides: Partial<CatalogConvergenceProduct> & {
    shortcode: string;
    name: string;
  },
): CatalogConvergenceProduct => ({
  id: parseEntityId("product", crypto.randomUUID()),
  aliases: [],
  brandId: null,
  brandName: null,
  categoryId: null,
  model: null,
  size: null,
  sizeSystem: null,
  color: null,
  fit: null,
  materialComposition: null,
  externalIds: [],
  hasOwnPhoto: false,
  hasPhotoImport: false,
  hasPurchase: false,
  hasInventory: false,
  ...overrides,
});

describe("product identity color & size normalization", () => {
  it("normalizes color synonyms and modifiers without false conflicts", () => {
    expect(
      compareNormalizedColor(
        normalizeColorValue("Heather Grey"),
        normalizeColorValue("Gray"),
      ),
    ).toBe("same");
    expect(
      compareNormalizedColor(
        normalizeColorValue("Midnight Black"),
        normalizeColorValue("Black"),
      ),
    ).toBe("same");
    expect(
      compareNormalizedColor(
        normalizeColorValue("Black"),
        normalizeColorValue("Cream"),
      ),
    ).toBe("different");
  });

  it("does not extract brand color words as product color", () => {
    expect(
      extractColorFromText("Red Peak Leather Work Boot", "Red Peak").color,
    ).toBeNull();
    expect(
      extractColorFromText("Red Peak Leather Work Boot Tan", "Red Peak").color,
    ).toBe("tan");
  });

  it("normalizes alpha, numeric, fractional, and waist sizes and detects conflicts", () => {
    expect(
      compareNormalizedSize(
        normalizeSizeValue("Medium"),
        normalizeSizeValue("M", "Alpha"),
      ),
    ).toBe("same");
    expect(
      compareNormalizedSize(
        normalizeSizeValue("US 9½"),
        normalizeSizeValue("9.5", "US"),
      ),
    ).toBe("same");
    expect(
      compareNormalizedSize(
        normalizeSizeValue("9", "US"),
        normalizeSizeValue("11", "US"),
      ),
    ).toBe("different");
    expect(
      compareNormalizedSize(normalizeSizeValue("M"), normalizeSizeValue("L")),
    ).toBe("different");
    expect(extractSizeFromText("Synthetic Shell - M Slate")).toEqual({
      size: "m",
      sizeSystem: "alpha",
    });
    expect(extractSizeFromText("Synthetic Denim Pant W32/L30")).toEqual({
      size: "32x30",
      sizeSystem: "waist",
    });
  });
});

describe("symmetric ProductIdentity convergence", () => {
  it("auto-merges reordered collaboration titles symmetrically across photo-first and purchase-second", () => {
    const photoProduct = {
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
    };
    const purchaseProduct = {
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
    };

    const forward = evaluateProductIdentityConvergence(
      photoProduct,
      purchaseProduct,
    );
    const reverse = evaluateProductIdentityConvergence(
      purchaseProduct,
      photoProduct,
    );

    expect(forward.tier).toBe("auto_merge");
    expect(reverse.tier).toBe("auto_merge");
    expect(forward.brandMatch).toBe(true);
    expect(forward.categoryMatch).toBe(true);
    expect(forward.distinctiveJaccard).toBe(1);
    expect(forward.hasVariantConflict).toBe(false);
    expect(forward.score).toBe(reverse.score);
  });

  it("converges photo-first Product with a purchase line bought from a multi-brand retailer when brand appears in title", () => {
    const photoProduct = makeCatalogProduct({
      shortcode: "PRD-A1B2",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasOwnPhoto: true,
      hasPhotoImport: true,
    });
    const purchaseLine = {
      name: "Maison Atelier x VeloSport Lunar Shoe - Black / US 9",
      sellerVendorId: SELLER_MULTI,
      sellerVendorName: "Boutique Retail Co",
      color: "Black",
      size: "9",
      sizeSystem: "US",
    };

    const decision = decideProductConvergence(purchaseLine, [
      { candidate: photoProduct },
    ]);

    expect(decision.decision).toBe("auto_bind");
    if (decision.decision !== "auto_bind")
      throw new Error("Expected auto_bind");
    expect(decision.target.candidate.shortcode).toBe("PRD-A1B2");
    expect(decision.target.evaluation.brandMentionMatch).toBe(true);
    expect(decision.target.evaluation.categoryCompatible).toBe(true);
  });

  it("enforces the variant conflict guard: never auto-merges or auto-binds conflicting colors or sizes", () => {
    const blackShoe = makeCatalogProduct({
      shortcode: "PRD-BLK1",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Black",
      size: "9",
      sizeSystem: "US",
      hasOwnPhoto: true,
    });
    const creamShoe = {
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Cream",
      size: "9",
      sizeSystem: "US",
    };
    const sizeElevenShoe = {
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Black",
      size: "11",
      sizeSystem: "US",
    };

    const colorConflict = evaluateProductIdentityConvergence(
      creamShoe,
      blackShoe,
      { visualSimilarity: 0.96 },
    );
    expect(colorConflict.tier).toBe("distinct_variant");
    expect(colorConflict.colorRelation).toBe("different");
    expect(colorConflict.hasVariantConflict).toBe(true);

    const sizeConflict = evaluateProductIdentityConvergence(
      sizeElevenShoe,
      blackShoe,
      { visualSimilarity: 0.96 },
    );
    expect(sizeConflict.tier).toBe("distinct_variant");
    expect(sizeConflict.sizeRelation).toBe("different");
    expect(sizeConflict.hasVariantConflict).toBe(true);

    const colorDecision = decideProductConvergence(creamShoe, [
      { candidate: blackShoe, visualSimilarity: 0.96 },
    ]);
    expect(colorDecision.decision).toBe("new");
  });

  it("auto-binds on high-confidence visual ANN similarity when brand/category align and variants do not conflict", () => {
    const existing = makeCatalogProduct({
      shortcode: "PRD-VIS1",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Black",
      hasPurchase: true,
    });
    const incomingPhoto = {
      name: "VeloSport Low Top Sneaker",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Black",
    };

    const decision = decideProductConvergence(incomingPhoto, [
      {
        candidate: existing,
        visualSimilarity: CONVERGENCE_VISUAL_AUTO_THRESHOLD + 0.03,
      },
    ]);
    expect(decision.decision).toBe("auto_bind");
    if (decision.decision !== "auto_bind")
      throw new Error("Expected auto_bind");
    expect(decision.target.candidate.shortcode).toBe("PRD-VIS1");
  });

  it("never auto-binds across conflicting categories or conflicting explicit brands", () => {
    const jacket = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_JACKETS,
    };
    const shoe = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
    };
    const otherBrand = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_OTHER,
      brandName: "OtherCo",
      categoryId: CAT_JACKETS,
    };

    expect(evaluateProductIdentityConvergence(jacket, shoe).tier).not.toBe(
      "auto_merge",
    );
    expect(evaluateProductIdentityConvergence(jacket, otherBrand).tier).toBe(
      "none",
    );
  });

  it("routes plausible ambiguous or tied same-brand candidates to review_queue instead of silently minting new", () => {
    const existingPegasus = makeCatalogProduct({
      shortcode: "PRD-AMB1",
      name: "VeloSport Pegasus Trail Running Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasOwnPhoto: true,
    });
    const genericIncoming = {
      name: "VeloSport Running Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
    };

    const singleAmbiguous = decideProductConvergence(genericIncoming, [
      { candidate: existingPegasus },
    ]);
    expect(singleAmbiguous.decision).toBe("review_queue");
    expect(singleAmbiguous.candidates).toHaveLength(1);

    const tieA = makeCatalogProduct({
      shortcode: "PRD-TIE1",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
    });
    const tieB = makeCatalogProduct({
      shortcode: "PRD-TIE2",
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
    });
    const tiedDecision = decideProductConvergence(
      {
        name: "VeloSport x Maison Atelier Lunar Shoe",
        brandId: BRAND_RUNNER,
        brandName: "VeloSport",
        categoryId: CAT_SHOES,
      },
      [{ candidate: tieA }, { candidate: tieB }],
    );
    expect(tiedDecision.decision).toBe("review_queue");
  });

  it("identifies already-split photo/purchase pairs and classifies autoMerge vs reviewQueue while excluding variant conflicts", () => {
    const photoMoon = makeCatalogProduct({
      shortcode: "PRD-PHO1",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Black",
      hasOwnPhoto: true,
      hasPhotoImport: true,
    });
    const purchaseMoon = makeCatalogProduct({
      shortcode: "PRD-PUR1",
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      size: "9",
      sizeSystem: "US",
      hasPurchase: true,
    });
    const purchaseMoonCream = makeCatalogProduct({
      shortcode: "PRD-PUR2",
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      color: "Cream",
      size: "9",
      sizeSystem: "US",
      hasPurchase: true,
    });
    const photoGeneric = makeCatalogProduct({
      shortcode: "PRD-PHO2",
      name: "VeloSport Trail Runner",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasOwnPhoto: true,
    });
    const purchasePartial = makeCatalogProduct({
      shortcode: "PRD-PUR3",
      name: "VeloSport Alpine Gore Trail Runner Pro",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasPurchase: true,
    });

    const result = findDuplicatePairsFromCatalog([
      photoMoon,
      purchaseMoon,
      purchaseMoonCream,
      photoGeneric,
      purchasePartial,
    ]);

    expect(result.scannedProductCount).toBe(5);
    expect(result.autoMerge).toHaveLength(1);
    expect(result.autoMerge[0]?.photoProduct.shortcode).toBe("PRD-PHO1");
    expect(result.autoMerge[0]?.purchaseProduct.shortcode).toBe("PRD-PUR1");

    // Cream variant is excluded from both autoMerge and reviewQueue against Black photoMoon.
    expect(
      [...result.autoMerge, ...result.reviewQueue].some(
        (pair) =>
          pair.photoProduct.shortcode === "PRD-PHO1" &&
          pair.purchaseProduct.shortcode === "PRD-PUR2",
      ),
    ).toBe(false);

    // Partial match lands in reviewQueue.
    expect(
      result.reviewQueue.some(
        (pair) =>
          pair.photoProduct.shortcode === "PRD-PHO2" &&
          pair.purchaseProduct.shortcode === "PRD-PUR3",
      ),
    ).toBe(true);
  });

  it("demotes many-to-one autoMerge collisions to reviewQueue in catalog scans", () => {
    const photo = makeCatalogProduct({
      shortcode: "PRD-PHO9",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasOwnPhoto: true,
    });
    const purchaseA = makeCatalogProduct({
      shortcode: "PRD-PURA",
      name: "Maison Atelier x VeloSport Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasPurchase: true,
    });
    const purchaseB = makeCatalogProduct({
      shortcode: "PRD-PURB",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      hasPurchase: true,
    });

    const result = findDuplicatePairsFromCatalog([photo, purchaseA, purchaseB]);
    expect(result.autoMerge).toHaveLength(0);
    expect(result.reviewQueue).toHaveLength(2);
  });
});
