import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  CONVERGENCE_INFERRED_MATCH_REASON,
  CONVERGENCE_VISUAL_INFERRED_THRESHOLD,
  decideProductConvergence,
  evaluateProductIdentityConvergence,
  findDuplicatePairsFromCatalog,
  type CatalogConvergenceProduct,
} from "./product-identity-convergence";
import {
  compareNormalizedColor,
  compareNormalizedSize,
  extractColorFromText,
  extractSizeFromText,
  normalizeColorValue,
  normalizeSizeValue,
} from "./proven-identity";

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

// Synthetic check-digit-valid barcode (GTIN-14 of UPC 036000291452).
const GTIN_A = "00036000291452";

describe("symmetric ProductIdentity convergence", () => {
  it("ranks reordered collaboration titles as inferred review candidates symmetrically", () => {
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

    expect(forward.tier).toBe("review_queue");
    expect(reverse.tier).toBe("review_queue");
    expect(forward.proofTier).toBe("inferred");
    expect(forward.provenBasis).toBeNull();
    expect(forward.brandMatch).toBe(true);
    expect(forward.categoryMatch).toBe(true);
    expect(forward.distinctiveJaccard).toBe(1);
    expect(forward.hasVariantConflict).toBe(false);
    expect(forward.score).toBe(reverse.score);
  });

  it("reviews (never auto-binds) a multi-brand retailer line whose title names the photo Product's brand", () => {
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

    expect(decision.decision).toBe("review_queue");
    if (decision.decision !== "review_queue")
      throw new Error("Expected review_queue");
    expect(decision.reason).toBe(CONVERGENCE_INFERRED_MATCH_REASON);
    const [top] = decision.candidates;
    expect(top?.candidate.shortcode).toBe("PRD-A1B2");
    expect(top?.evaluation.proofTier).toBe("inferred");
    expect(top?.evaluation.brandMentionMatch).toBe(true);
    expect(top?.evaluation.categoryCompatible).toBe(true);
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

  it("never auto-binds on visual ANN similarity alone, however high", () => {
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
        visualSimilarity: CONVERGENCE_VISUAL_INFERRED_THRESHOLD + 0.03,
      },
    ]);
    expect(decision.decision).toBe("review_queue");
    expect(decision.candidates[0]?.candidate.shortcode).toBe("PRD-VIS1");
    expect(decision.candidates[0]?.evaluation.proofTier).toBe("inferred");
  });

  it("auto-binds only on brand + model + color + size proof", () => {
    const existing = makeCatalogProduct({
      shortcode: "PRD-PRV1",
      name: "VeloSport Lunar Trail Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      model: "LT-2041",
      color: "Black",
      size: "9",
      sizeSystem: "US",
      hasOwnPhoto: true,
    });
    const incoming = {
      name: "Lunar Trail Running Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      model: "lt2041",
      color: "black",
      size: "US 9",
    };

    const decision = decideProductConvergence(incoming, [
      { candidate: existing },
    ]);
    expect(decision.decision).toBe("auto_bind");
    if (decision.decision !== "auto_bind")
      throw new Error("Expected auto_bind");
    expect(decision.target.evaluation.proofTier).toBe("proven");
    expect(decision.target.evaluation.provenBasis).toBe(
      "brand_model_color_size",
    );

    // Distinct shade ("Midnight Black" vs "Black") is inferred, never proven.
    const shadeDiff = evaluateProductIdentityConvergence(
      { ...incoming, color: "Midnight Black" },
      existing,
    );
    expect(shadeDiff.tier).toBe("review_queue");
    expect(shadeDiff.proofTier).toBe("inferred");
    expect(shadeDiff.provenBasis).toBeNull();

    // Missing size on one side is a partial variant: inferred, not proven.
    const partial = evaluateProductIdentityConvergence(
      { ...incoming, size: null },
      existing,
    );
    expect(partial.tier).toBe("review_queue");
    expect(partial.proofTier).toBe("inferred");
    expect(partial.provenBasis).toBeNull();
  });

  it("proves a shared verified GTIN but treats a bare identifier flag as inferred", () => {
    const left = {
      name: "VeloSport Trail Sock",
      brandId: BRAND_RUNNER,
      verifiedIdentifiers: { gtins: [GTIN_A] },
    };
    const right = {
      name: "Trail Running Sock",
      brandId: BRAND_RUNNER,
      verifiedIdentifiers: { gtins: ["036000291452"] },
    };
    const proven = evaluateProductIdentityConvergence(left, right);
    expect(proven.tier).toBe("auto_merge");
    expect(proven.proofTier).toBe("proven");
    expect(proven.provenBasis).toBe("gtin");

    const flagged = evaluateProductIdentityConvergence(
      { name: left.name, brandId: BRAND_RUNNER },
      { name: right.name, brandId: BRAND_RUNNER },
      { exactIdentifierMatch: true },
    );
    expect(flagged.tier).toBe("review_queue");
    expect(flagged.proofTier).toBe("inferred");
  });

  it("never auto-binds across conflicting categories or conflicting explicit brands", () => {
    const jacket = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_JACKETS,
      verifiedIdentifiers: { gtins: [GTIN_A] },
    };
    const sameCategoryJacket = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_JACKETS,
      verifiedIdentifiers: { gtins: [GTIN_A] },
    };
    const shoe = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      verifiedIdentifiers: { gtins: [GTIN_A] },
    };
    const otherBrand = {
      name: "VeloSport Lunar Shell",
      brandId: BRAND_OTHER,
      brandName: "OtherCo",
      categoryId: CAT_JACKETS,
    };

    expect(
      evaluateProductIdentityConvergence(jacket, sameCategoryJacket).tier,
    ).toBe("auto_merge");
    expect(evaluateProductIdentityConvergence(jacket, shoe).tier).toBe(
      "review_queue",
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
      verifiedIdentifiers: { gtins: [GTIN_A] },
      hasOwnPhoto: true,
      hasPhotoImport: true,
    });
    const purchaseMoon = makeCatalogProduct({
      shortcode: "PRD-PUR1",
      name: "Lunar Shoe",
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      size: "9",
      sizeSystem: "US",
      verifiedIdentifiers: { gtins: [GTIN_A] },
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
    expect(result.autoMerge[0]?.evaluation.provenBasis).toBe("gtin");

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
    const variant = {
      brandId: BRAND_RUNNER,
      brandName: "VeloSport",
      categoryId: CAT_SHOES,
      model: "LS-77",
      color: "Black",
      size: "9",
      sizeSystem: "US",
    };
    const photo = makeCatalogProduct({
      ...variant,
      shortcode: "PRD-PHO9",
      name: "VeloSport x Maison Atelier Lunar Shoe",
      hasOwnPhoto: true,
    });
    const purchaseA = makeCatalogProduct({
      ...variant,
      shortcode: "PRD-PURA",
      name: "Maison Atelier x VeloSport Lunar Shoe",
      hasPurchase: true,
    });
    const purchaseB = makeCatalogProduct({
      ...variant,
      shortcode: "PRD-PURB",
      name: "Lunar Shoe LS77",
      hasPurchase: true,
    });

    const result = findDuplicatePairsFromCatalog([photo, purchaseA, purchaseB]);
    expect(result.autoMerge).toHaveLength(0);
    expect(result.reviewQueue).toHaveLength(2);
  });
});

const BRAND_PANTRY = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000103",
);
const CAT_PET_FOOD = parseEntityId(
  "productCategory",
  "00000000-0000-4000-8000-000000000203",
);
const CAT_HOODIES = parseEntityId(
  "productCategory",
  "00000000-0000-4000-8000-000000000204",
);

const pantryItem = (name: string) => ({
  name,
  brandId: BRAND_PANTRY,
  brandName: "Harborline",
  categoryId: CAT_PET_FOOD,
});

describe("non-apparel quantity and flavor convergence guards", () => {
  it("ranks reworded consumable titles that agree on quantity and flavor as inferred", () => {
    const evaluation = evaluateProductIdentityConvergence(
      pantryItem("Harborline Kibble Adult Dry Dog Food, Chicken Recipe 15 lb"),
      pantryItem("harborline adult dry dog food kibble chicken recipe - 15 LB"),
    );
    expect(evaluation.tier).toBe("review_queue");
    expect(evaluation.proofTier).toBe("inferred");
    expect(evaluation.quantityRelation).toBe("same");
    expect(evaluation.flavorRelation).toBe("same");
  });

  it.each([
    [
      "Kibble Adult Dry Dog Food Chicken Recipe 4.5 lb",
      "Kibble Adult Dry Dog Food Chicken Recipe 15 lb",
    ],
    [
      "Organic Baby Spring Mix Salad Greens 5 oz",
      "Organic Baby Spring Mix Salad Greens 10 oz",
    ],
    ["Sparkling Mineral Water Lime 500 ml", "Sparkling Mineral Water Lime 1 L"],
    [
      "Sparkling Mineral Water Lime 12 Pack",
      "Sparkling Mineral Water Lime 24 Pack",
    ],
  ])("blocks pack-size mismatch %s vs %s", (left, right) => {
    const evaluation = evaluateProductIdentityConvergence(
      pantryItem(left),
      pantryItem(right),
      { visualSimilarity: 0.95 },
    );
    expect(evaluation.quantityRelation).toBe("different");
    expect(evaluation.hasVariantConflict).toBe(true);
    expect(evaluation.tier).toBe("distinct_variant");
  });

  it.each([
    ["Creamy Peanut Spread Jar 16 oz", "Creamy Peanut Spread Jar 1 lb"],
    ["Cold Pressed Olive Oil Tin 1000 ml", "Cold Pressed Olive Oil Tin 1 L"],
    ["Cold Pressed Olive Oil Tin 1 L", "Cold Pressed Olive Oil Tin"],
  ])("still pairs equivalent or omitted quantity %s vs %s", (left, right) => {
    const evaluation = evaluateProductIdentityConvergence(
      pantryItem(left),
      pantryItem(right),
    );
    expect(evaluation.quantityRelation).not.toBe("different");
    expect(evaluation.tier).toBe("review_queue");
    expect(evaluation.proofTier).toBe("inferred");
  });

  it("compares structured consumable sizes by normalized quantity", () => {
    expect(
      compareNormalizedSize(
        normalizeSizeValue("16 oz"),
        normalizeSizeValue("1 lb"),
      ),
    ).toBe("same");
    expect(
      compareNormalizedSize(
        normalizeSizeValue("4.5 lb"),
        normalizeSizeValue("15 lb"),
      ),
    ).toBe("different");
  });

  it.each([
    [
      "Daily Dental Chews Medium Dog Treats Original 36 ct",
      "Daily Dental Chews Medium Dog Treats Blueberry 36 ct",
    ],
    [
      "Cultured Butter Sticks Unsalted 4 ct",
      "Cultured Butter Sticks Salted 4 ct",
    ],
    [
      "Grain Free Wet Cat Food Pate Chicken 3 oz",
      "Grain Free Wet Cat Food Pate Salmon 3 oz",
    ],
  ])("blocks flavor mismatch %s vs %s", (left, right) => {
    const evaluation = evaluateProductIdentityConvergence(
      pantryItem(left),
      pantryItem(right),
      { visualSimilarity: 0.95 },
    );
    expect(evaluation.flavorRelation).toBe("different");
    expect(evaluation.tier).toBe("distinct_variant");
    expect(
      decideProductConvergence(pantryItem(left), [
        {
          candidate: makeCatalogProduct({
            ...pantryItem(right),
            shortcode: "PRD-FLV1",
          }),
          visualSimilarity: 0.95,
        },
      ]).decision,
    ).toBe("new");
  });

  it("lets a shared verified GTIN outrank title-derived quantity and flavor readings", () => {
    const evaluation = evaluateProductIdentityConvergence(
      {
        ...pantryItem("Daily Dental Chews Original 36 ct"),
        verifiedIdentifiers: { gtins: [GTIN_A] },
      },
      {
        ...pantryItem("Daily Dental Chews Blueberry 30 ct"),
        verifiedIdentifiers: { gtins: [GTIN_A] },
      },
    );
    expect(evaluation.flavorRelation).toBe("different");
    expect(evaluation.quantityRelation).toBe("different");
    expect(evaluation.tier).toBe("auto_merge");
    expect(evaluation.provenBasis).toBe("gtin");
  });

  it("keeps verified barcode proof when only title-derived color and size disagree", () => {
    const verifiedIdentifiers = { gtins: [GTIN_A] };
    const left = { name: "Black Small Synthetic Jacket", verifiedIdentifiers };
    const right = { name: "White Large Synthetic Jacket", verifiedIdentifiers };
    expect(evaluateProductIdentityConvergence(left, right)).toMatchObject({
      provenBasis: "gtin",
      tier: "auto_merge",
    });
    expect(
      evaluateProductIdentityConvergence(
        { ...left, color: "Black" },
        { ...right, color: "White" },
      ).tier,
    ).toBe("distinct_variant");
  });

  it("keeps quantity and flavor vetoes when the shared identifier only ranks", () => {
    expect(
      evaluateProductIdentityConvergence(
        pantryItem("Synthetic Dental Chews Original 36 ct"),
        pantryItem("Synthetic Dental Chews Blueberry 30 ct"),
        { exactIdentifierMatch: true },
      ),
    ).toMatchObject({
      exactIdentifierMatch: true,
      flavorRelation: "different",
      quantityRelation: "different",
      tier: "distinct_variant",
    });
  });

  it("buckets different encodings of the same barcode without text overlap", () => {
    const photo = makeCatalogProduct({
      shortcode: "PRD-PHO1",
      name: "Celestial Astronomer Optics",
      hasOwnPhoto: true,
      verifiedIdentifiers: { gtins: [GTIN_A] },
    });
    const purchased = makeCatalogProduct({
      shortcode: "PRD-PUR1",
      name: "Synthetic Telescope",
      hasPurchase: true,
      verifiedIdentifiers: { gtins: ["036000291452"] },
    });
    expect(
      findDuplicatePairsFromCatalog([photo, purchased]).autoMerge,
    ).toMatchObject([{ evaluation: { provenBasis: "gtin" } }]);
  });

  it("ignores flavor vocabulary for apparel and keeps visual apparel candidates in review", () => {
    const evaluation = evaluateProductIdentityConvergence(
      {
        name: "Trailhead Fleece Hoodie Original Fit",
        brandId: BRAND_RUNNER,
        brandName: "Trailhead",
        categoryId: CAT_HOODIES,
        color: "Mint",
        size: "M",
      },
      {
        name: "Trailhead Fleece Pullover - Mint",
        brandId: BRAND_RUNNER,
        brandName: "Trailhead",
        categoryId: CAT_HOODIES,
        color: "Mint",
        size: "Medium",
      },
      { visualSimilarity: 0.84 },
    );
    expect(evaluation.flavorRelation).toBe("unknown");
    expect(evaluation.hasVariantConflict).toBe(false);
    expect(evaluation.tier).toBe("review_queue");
    expect(evaluation.proofTier).toBe("inferred");
  });

  it("excludes pack-size splits from catalog duplicate scans while pairing equivalent units", () => {
    const photoSmall = makeCatalogProduct({
      ...pantryItem("Organic Baby Spring Mix Salad Greens 5 oz"),
      shortcode: "PRD-GRN1",
      hasOwnPhoto: true,
    });
    const purchaseLarge = makeCatalogProduct({
      ...pantryItem("Organic Baby Spring Mix Salad Greens 10 oz"),
      shortcode: "PRD-GRN2",
      hasPurchase: true,
    });
    const photoPound = makeCatalogProduct({
      ...pantryItem("Creamy Peanut Spread Jar 16 oz"),
      shortcode: "PRD-PNB1",
      hasOwnPhoto: true,
    });
    const purchasePound = makeCatalogProduct({
      ...pantryItem("Creamy Peanut Spread Jar 1 lb"),
      shortcode: "PRD-PNB2",
      hasPurchase: true,
    });

    const result = findDuplicatePairsFromCatalog([
      photoSmall,
      purchaseLarge,
      photoPound,
      purchasePound,
    ]);
    expect(result.autoMerge).toHaveLength(0);
    const reviewPairs = result.reviewQueue.map(
      (pair) =>
        `${pair.photoProduct.shortcode}:${pair.purchaseProduct.shortcode}`,
    );
    expect(reviewPairs).not.toContain("PRD-GRN1:PRD-GRN2");
    expect(reviewPairs).toContain("PRD-PNB1:PRD-PNB2");
  });
});
