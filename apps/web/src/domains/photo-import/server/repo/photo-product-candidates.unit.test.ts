import { parseEntityId } from "@cubby/schemas/identifiers";
import type { ProductVariantComparison } from "@cubby/schemas/product-variant-comparison";
import { describe, expect, it } from "vite-plus/test";

import { forgeWearEvidence } from "#web/tests/fixtures/product-identity-evidence.ts";

import {
  photoLookupIdentifiers,
  rankPhotoProductCandidates,
} from "./photo-product-candidates";
import { verifiedGtinsOf } from "./run/photo-review-evidence";

const brandId = parseEntityId("vendor", "00000000-0000-4000-8000-000000000041");

const comparison = (
  color: "same" | "different" | "unknown",
  size: "same" | "different" | "unknown",
  firstTitle: string,
  secondTitle: string,
): ProductVariantComparison => ({
  color: { relation: color },
  size: { relation: size },
  evidence: { firstTitle, secondTitle },
});

describe("photo product candidate ranking", () => {
  it("uses label size evidence to rank a matching boot over a conflicting size", () => {
    const candidate = (name: string) => ({
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: name.endsWith("7") ? "PRD-4K7M" : "PRD-8B2Q",
      name,
      brandName: "ForgeWear",
      brandId,
      hasOwnPhoto: true,
      hasPhotoImport: true,
      hasPurchase: false,
      hasInventory: false,
    });
    const size9 = candidate("ForgeWear tan work boots size 9");
    const size7 = candidate("ForgeWear tan work boots size 7");
    const ranked = rankPhotoProductCandidates(
      { name: "ForgeWear tan work boots", brandName: "ForgeWear", brandId },
      [size9, size7],
      ["US 7"],
      new Map([
        [
          size9.id,
          comparison(
            "same",
            "different",
            "ForgeWear tan work boots\nUS 7",
            size9.name,
          ),
        ],
        [
          size7.id,
          comparison(
            "same",
            "same",
            "ForgeWear tan work boots\nUS 7",
            size7.name,
          ),
        ],
      ]),
    );
    expect(ranked.map((item) => item.shortcode)).toEqual([
      "PRD-4K7M",
      "PRD-8B2Q",
    ]);
    expect(ranked[1]?.variant.size.relation).toBe("different");
  });
  it("uses returned variant relations to rank the observed color and size", () => {
    const products = forgeWearEvidence.products.map((product) => ({
      id: parseEntityId("product", crypto.randomUUID()),
      ...product,
      brandName: forgeWearEvidence.brand,
      brandId,
    }));
    const comparisons = new Map(
      products.map((product) => [
        product.id,
        comparison(
          product.shortcode === forgeWearEvidence.expected.matchedProduct
            ? "same"
            : "different",
          product.shortcode === forgeWearEvidence.expected.matchedProduct
            ? "same"
            : "different",
          forgeWearEvidence.observedName,
          product.name,
        ),
      ]),
    );
    const ranked = rankPhotoProductCandidates(
      {
        name: forgeWearEvidence.observedName,
        brandName: forgeWearEvidence.brand,
        brandId,
      },
      products,
      [],
      comparisons,
    );
    expect(ranked[0]?.shortcode).toBe(
      forgeWearEvidence.expected.matchedProduct,
    );
  });

  it("does not penalize unknown relations and penalizes only explicit difference", () => {
    const candidate = (shortcode: string, name: string) => ({
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode,
      name,
      brandName: "ForgeWear",
      brandId,
      hasOwnPhoto: true,
      hasPhotoImport: true,
      hasPurchase: false,
      hasInventory: false,
    });
    const unknown = candidate("PRD-4K7M", "ForgeWear tan work boots size 9");
    const different = candidate("PRD-8B2Q", "ForgeWear tan work boots size 7");
    const ranked = rankPhotoProductCandidates(
      {
        name: "ForgeWear tan work boots size 7",
        brandName: "ForgeWear",
        brandId,
      },
      [unknown, different],
      [],
      new Map([
        [
          unknown.id,
          comparison("unknown", "unknown", "proposal", unknown.name),
        ],
        [
          different.id,
          comparison("same", "different", "proposal", different.name),
        ],
      ]),
    );
    expect(ranked.map((item) => item.shortcode)).toEqual([
      "PRD-4K7M",
      "PRD-8B2Q",
    ]);
    expect(ranked[0]?.factors).not.toContainEqual(
      expect.objectContaining({ label: "Explicit variant conflict" }),
    );
  });

  it("finds a compact vendor title and favors the purchase variant without an own photo", () => {
    const candidate = (
      shortcode: string,
      name: string,
      hasOwnPhoto: boolean,
      hasPhotoImport: boolean,
    ) => ({
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode,
      name,
      brandName: "ForgeWear",
      brandId,
      hasOwnPhoto,
      hasPhotoImport,
      hasPurchase: true,
      hasInventory: false,
    });
    const ranked = rankPhotoProductCandidates(
      {
        name: "ForgeWear loose fit pocket T-shirt, black small",
        brandName: "ForgeWear",
        brandId,
      },
      [
        candidate(
          "PRD-4K7M",
          "ForgeWearMenLooseFitPocketT-ShirtBlackSmall",
          false,
          false,
        ),
        candidate(
          "PRD-8B2Q",
          "ForgeWear loose fit pocket T-shirt black small",
          true,
          true,
        ),
        candidate(
          "PRD-9C3R",
          "ForgeWear loose fit pocket T-shirt navy small",
          false,
          false,
        ),
        candidate("PRD-7A2F", "ForgeWear socks", false, false),
      ],
    );
    expect(ranked.map((item) => item.shortcode)).toEqual([
      "PRD-4K7M",
      "PRD-8B2Q",
      "PRD-9C3R",
    ]);
  });

  it("surfaces a visually similar Product with bounded weight that cannot override exact identifiers or variant conflicts", () => {
    const visualOnly = {
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: "PRD-2V8K",
      name: "Cast Iron Skillet 10 inch",
      brandName: "IronCraft",
      brandId: null,
      visualSimilarity: 0.9,
      hasOwnPhoto: true,
      hasPhotoImport: false,
      hasPurchase: false,
      hasInventory: false,
    };
    const conflictingVisual = {
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: "PRD-6M9P",
      name: "ForgeWear tan work boots size 11",
      brandName: "ForgeWear",
      brandId,
      visualSimilarity: 0.95,
      hasOwnPhoto: true,
      hasPhotoImport: false,
      hasPurchase: false,
      hasInventory: false,
    };
    const exactIdMatch = {
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: "PRD-3X4Q",
      name: "ForgeWear tan work boots size 9",
      brandName: "ForgeWear",
      brandId,
      exactIdentifier: true,
      matchedIdentifiers: ["012345678905"],
      hasOwnPhoto: false,
      hasPhotoImport: false,
      hasPurchase: true,
      hasInventory: false,
    };
    const ranked = rankPhotoProductCandidates(
      {
        name: "ForgeWear tan work boots size 9",
        brandName: "ForgeWear",
        brandId,
      },
      [visualOnly, conflictingVisual, exactIdMatch],
      [],
      new Map([
        [
          conflictingVisual.id,
          comparison("same", "different", "proposal", conflictingVisual.name),
        ],
        [
          exactIdMatch.id,
          comparison("same", "same", "proposal", exactIdMatch.name),
        ],
      ]),
    );
    expect(ranked[0]?.shortcode).toBe("PRD-3X4Q");
    const visualHit = ranked.find((item) => item.shortcode === "PRD-2V8K");
    expect(visualHit?.factors).toContainEqual({
      label: "Visual photo similarity",
      points: 41,
    });
    const conflictHit = ranked.find((item) => item.shortcode === "PRD-6M9P");
    expect(conflictHit?.factors).toContainEqual({
      label: "Explicit variant conflict",
      points: -80,
    });
  });

  it("converges reordered brand/category titles and blocks conflicting structured apparel variants", () => {
    const categoryId = parseEntityId(
      "productCategory",
      "00000000-0000-4000-8000-000000000055",
    );
    const matchingPurchase = {
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: "PRD-5M1A",
      name: "Atelier x ForgeWear Lunar Shoe",
      brandName: "ForgeWear",
      brandId,
      categoryId,
      color: "Black",
      size: "9",
      sizeSystem: "US",
      hasOwnPhoto: false,
      hasPhotoImport: false,
      hasPurchase: true,
      hasInventory: false,
    };
    const conflictingColorPurchase = {
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: "PRD-5M1B",
      name: "Atelier x ForgeWear Lunar Shoe",
      brandName: "ForgeWear",
      brandId,
      categoryId,
      color: "Cream",
      size: "9",
      sizeSystem: "US",
      hasOwnPhoto: false,
      hasPhotoImport: false,
      hasPurchase: true,
      hasInventory: false,
    };

    const ranked = rankPhotoProductCandidates(
      {
        name: "ForgeWear x Atelier Lunar Shoe",
        brandName: "ForgeWear",
        brandId,
        categoryId,
        color: "Black",
        size: "9",
        sizeSystem: "US",
      },
      [conflictingColorPurchase, matchingPurchase],
    );

    expect(ranked[0]?.shortcode).toBe("PRD-5M1A");
    // A title-only match (no model, no verified identifier) is never proven.
    expect(ranked[0]?.convergenceTier).toBe("review_queue");
    expect(ranked[0]?.proofTier).toBe("inferred");
    expect(ranked[0]?.provenBasis).toBeNull();
    expect(ranked[1]?.shortcode).toBe("PRD-5M1B");
    expect(ranked[1]?.convergenceTier).toBe("distinct_variant");
    expect(ranked[1]?.variant.color.relation).toBe("different");
  });

  describe("proof tiers", () => {
    // Synthetic, check-digit-valid UPC-A and its canonical GTIN-14.
    const upc = "036000291452";
    const gtin14 = "00036000291452";
    const categoryId = parseEntityId(
      "productCategory",
      "00000000-0000-4000-8000-000000000056",
    );
    const catalogTee = (overrides: Record<string, unknown> = {}) => ({
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: "PRD-7T1E",
      name: "ForgeWear Ridge Tee",
      brandName: "ForgeWear",
      brandId,
      categoryId,
      model: "RT-200",
      color: "Navy",
      size: "M",
      hasOwnPhoto: false,
      hasPhotoImport: false,
      hasPurchase: true,
      hasInventory: false,
      ...overrides,
    });

    it("proves a verified gtin_14 shared with the catalog Product", () => {
      const verifiedGtins = verifiedGtinsOf([
        { kind: "gtin_14", externalId: gtin14 },
      ]);
      expect(verifiedGtins).toEqual([gtin14]);
      const [ranked] = rankPhotoProductCandidates(
        { name: "Ridge tee", brandName: "ForgeWear", brandId, verifiedGtins },
        [
          catalogTee({
            model: null,
            color: null,
            size: null,
            verifiedGtins: [gtin14],
            exactIdentifier: true,
          }),
        ],
      );
      expect(ranked?.proofTier).toBe("proven");
      expect(ranked?.provenBasis).toBe("gtin");
      expect(ranked?.convergenceTier).toBe("auto_merge");
    });

    it("matches an OCR-read 12-digit UPC to a stored GTIN-14 but never proves it", () => {
      expect(photoLookupIdentifiers([upc])).toEqual([upc, gtin14]);
      const [ranked] = rankPhotoProductCandidates(
        { name: "Ridge tee", brandName: "ForgeWear", brandId },
        [
          catalogTee({
            model: null,
            color: null,
            size: null,
            verifiedGtins: [gtin14],
            exactIdentifier: true,
            matchedIdentifiers: [gtin14],
          }),
        ],
        [`UPC ${upc}`],
      );
      expect(ranked?.proofTier).toBe("inferred");
      expect(ranked?.provenBasis).toBeNull();
      expect(ranked?.convergenceTier).not.toBe("auto_merge");
    });

    it("proves the same brand, model, color and size", () => {
      const [ranked] = rankPhotoProductCandidates(
        {
          name: "Ridge tee navy medium",
          brandName: "ForgeWear",
          brandId,
          categoryId,
          model: "rt200",
          color: "navy",
          size: "Medium",
        },
        [catalogTee()],
      );
      expect(ranked?.proofTier).toBe("proven");
      expect(ranked?.provenBasis).toBe("brand_model_color_size");
    });

    it("never proves a structured match whose size conflicts", () => {
      const [ranked] = rankPhotoProductCandidates(
        {
          name: "Ridge tee navy large",
          brandName: "ForgeWear",
          brandId,
          categoryId,
          model: "RT-200",
          color: "Navy",
          size: "L",
        },
        [catalogTee()],
      );
      expect(ranked?.proofTier).toBe("none");
      expect(ranked?.provenBasis).toBeNull();
    });
  });
});
