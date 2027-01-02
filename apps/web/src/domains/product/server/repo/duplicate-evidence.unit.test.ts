import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateProductDuplicateEvidence,
  type ProductDuplicateCandidate,
  type ProductDuplicateRecord,
} from "~/domains/product/server/repo/duplicate-evidence";
import { rankEvidence } from "~/server/generic/duplicates/core";
import { formatDuplicateEvidence } from "~/server/generic/duplicates/wording";

const BRAND_A = parseEntityId("vendor", "00000000-0000-4000-8000-000000000101");
const BRAND_B = parseEntityId("vendor", "00000000-0000-4000-8000-000000000102");
const CAT_A = "00000000-0000-4000-8000-000000000201";
const CAT_B = "00000000-0000-4000-8000-000000000202";
const GROUP_A = "00000000-0000-4000-8000-000000000301";
const ID_LEFT = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000001",
);
const ID_RIGHT = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000002",
);
// Synthetic check-digit-valid GTIN-14 values.
const GTIN_1 = "00036000291452";
const GTIN_2 = "00012345678905";

function makeRecord(
  overrides: Partial<ProductDuplicateRecord> & {
    id: ProductDuplicateRecord["id"];
  },
): ProductDuplicateRecord {
  return {
    shortcode: overrides.id === ID_LEFT ? "PRD-SYN1" : "PRD-SYN2",
    name: "Synthetic Trail Kettle",
    aliases: [],
    brandId: BRAND_A,
    brandName: "Synthetic Outdoors",
    categoryId: CAT_A,
    model: null,
    size: null,
    color: null,
    fit: null,
    attributes: {},
    ratingProfile: null,
    groupKey: null,
    externalIds: [],
    ...overrides,
  };
}

function evaluatePair(
  leftOverrides: Partial<ProductDuplicateRecord>,
  rightOverrides: Partial<ProductDuplicateRecord>,
  markedDistinct = false,
) {
  const candidate: ProductDuplicateCandidate = {
    kind: "pair",
    leftId: ID_LEFT,
    rightId: ID_RIGHT,
    left: makeRecord({ id: ID_LEFT, ...leftOverrides }),
    right: makeRecord({ id: ID_RIGHT, ...rightOverrides }),
    markedDistinct,
  };
  const evidence = evaluateProductDuplicateEvidence(candidate);
  return {
    evidence,
    codes: evidence.map((item) => item.code),
    rank: rankEvidence(evidence),
    wording: evidence.map((item) => formatDuplicateEvidence(item)),
  };
}

describe("evaluateProductDuplicateEvidence", () => {
  it("ranks shared verified GTIN-14 without conflicts as proof", () => {
    const result = evaluatePair(
      {
        name: "Synthetic Kettle",
        externalIds: [{ source: "gtin", kind: "gtin_14", externalId: GTIN_1 }],
      },
      {
        name: "Synthetic Pour-Over Kettle",
        externalIds: [
          { source: "upcitemdb", kind: "gtin_14", externalId: GTIN_1 },
        ],
      },
    );
    expect(result.rank).toBe("proof");
    expect(result.codes).toEqual(["product_shared_gtin"]);
    expect(result.wording[0]).toContain("Same barcode");
  });

  it("ranks shared ASIN and same-source MPN as proof, and cross-source MPN / uncorroborated SKU as likely", () => {
    const asinMatch = evaluatePair(
      {
        name: "Synthetic Lamp",
        externalIds: [
          { source: "amazon", kind: "asin", externalId: "B07SYN1234" },
        ],
      },
      {
        name: "Synthetic Desk Lamp",
        externalIds: [
          { source: "amazon-ca", kind: "asin", externalId: "b07syn1234" },
        ],
      },
    );
    expect(asinMatch.rank).toBe("proof");
    expect(asinMatch.codes).toEqual(["product_shared_exact_identifier"]);

    const crossSourceMpn = evaluatePair(
      {
        name: "Synthetic Wrench",
        externalIds: [
          {
            source: "synthetic-a",
            kind: "manufacturer_part",
            externalId: "MP-42",
          },
        ],
      },
      {
        name: "Synthetic Ratchet Wrench",
        externalIds: [
          {
            source: "synthetic-b",
            kind: "manufacturer_part",
            externalId: "mp-42",
          },
        ],
      },
    );
    expect(crossSourceMpn.rank).toBe("likely");
    expect(crossSourceMpn.codes).toEqual(["product_shared_exact_identifier"]);

    const skuWithoutExactName = evaluatePair(
      {
        name: "Synthetic Desk Tray",
        externalIds: [
          { source: "shop-a", kind: "retailer_sku", externalId: "SKU-900" },
        ],
      },
      {
        name: "Synthetic Organizer Tray",
        externalIds: [
          { source: "shop-a", kind: "retailer_sku", externalId: "sku-900" },
        ],
      },
    );
    expect(skuWithoutExactName.rank).toBe("likely");
  });

  it("ranks same brand + model + color + size as proof, and same brand + model without variant as likely", () => {
    const full = evaluatePair(
      { model: "RIDGE-100", color: "Black", size: "M" },
      { model: "ridge100", color: "black", size: "Medium" },
    );
    expect(full.rank).toBe("proof");
    expect(full.codes).toEqual(["product_same_brand_model_variant"]);

    const modelOnly = evaluatePair(
      { name: "Synthetic Drill", model: "DR-500" },
      { name: "Synthetic Cordless Drill", model: "DR500" },
    );
    expect(modelOnly.rank).toBe("likely");
    expect(modelOnly.codes).toEqual(["product_same_brand_model"]);
  });

  it("ranks same-brand exact normalized name (including brand-in-title) as likely, and never lists name similarity alone", () => {
    const sameBrandName = evaluatePair(
      { name: "Trail Mug", brandId: BRAND_A, brandName: "Synthetic Outdoors" },
      {
        name: "Synthetic Outdoors Trail Mug",
        brandId: null,
        brandName: null,
      },
    );
    expect(sameBrandName.rank).toBe("likely");
    expect(sameBrandName.codes).toEqual(["product_same_brand_exact_name"]);

    const similarName = evaluatePair(
      { name: "Merino Wool Crew Socks" },
      { name: "Merino Wool Crew" },
    );
    expect(similarName.rank).toBe("none");

    const unbrandedExact = evaluatePair(
      { name: "Organic Rolled Oats", brandId: null, brandName: null },
      { name: "Organic Rolled-Oats", brandId: null, brandName: null },
    );
    expect(unbrandedExact.rank).toBe("possible");
    expect(unbrandedExact.codes).toEqual(["product_same_normalized_name"]);
  });

  it.each<
    [string, Partial<ProductDuplicateRecord>, Partial<ProductDuplicateRecord>]
  >([
    [
      "apparel size",
      { name: "Cotton Tee", model: "CT-10", size: "S" },
      { name: "Cotton Tee", model: "CT-10", size: "L" },
    ],
    [
      "color",
      { name: "Cotton Tee", model: "CT-10", color: "Black" },
      { name: "Cotton Tee", model: "CT-10", color: "Navy" },
    ],
    [
      "pack count",
      { name: "Alkaline Batteries 12 Pack" },
      { name: "Alkaline Batteries 24 Pack" },
    ],
    [
      "net weight",
      { name: "Rolled Oats 16 oz" },
      { name: "Rolled Oats 32 oz" },
    ],
    [
      "physical length",
      { name: "Synthetic Paint Roller 9 in" },
      { name: "Synthetic Paint Roller 4 in" },
    ],
    [
      "flavor",
      { name: "Sparkling Water Original" },
      { name: "Sparkling Water Blueberry" },
    ],
    [
      "recorded model",
      { name: "Cordless Drill", model: "DR-100" },
      { name: "Cordless Drill", model: "DR-200" },
    ],
    [
      "attributes",
      { name: "Reserve Blend", attributes: { vintage: "2021" } },
      { name: "Reserve Blend", attributes: { vintage: "2022" } },
    ],
    [
      "different GTINs",
      {
        name: "Trail Mug",
        externalIds: [{ source: "gtin", kind: "gtin_14", externalId: GTIN_1 }],
      },
      {
        name: "Trail Mug",
        externalIds: [{ source: "gtin", kind: "gtin_14", externalId: GTIN_2 }],
      },
    ],
  ])("vetoes differing %s", (_label, left, right) => {
    const result = evaluatePair(left, right);
    expect(result.rank).toBe("none");
    expect(result.codes).toContain("product_variant_conflict");
  });

  it("vetoes different brands, same product group, marked-distinct pairs, and skips misc products", () => {
    expect(
      evaluatePair(
        { brandId: BRAND_A, brandName: "Synthetic Alpha", name: "Trail Mug" },
        { brandId: BRAND_B, brandName: "Synthetic Beta", name: "Trail Mug" },
      ).rank,
    ).toBe("none");

    expect(
      evaluatePair(
        { name: "Trail Mug", groupKey: GROUP_A },
        { name: "Trail Mug", groupKey: GROUP_A },
      ).rank,
    ).toBe("none");

    expect(
      evaluatePair({ name: "Trail Mug" }, { name: "Trail Mug" }, true).rank,
    ).toBe("none");

    expect(
      evaluatePair({ name: "Misc: Hardware" }, { name: "Misc: Hardware" }).rank,
    ).toBe("none");
  });

  it("treats category conflict and unstated variant as against signals rather than losing strong identifier matches", () => {
    const crossCategoryGtin = evaluatePair(
      {
        categoryId: CAT_A,
        externalIds: [{ source: "gtin", kind: "gtin_14", externalId: GTIN_1 }],
      },
      {
        categoryId: CAT_B,
        externalIds: [
          { source: "upcitemdb", kind: "gtin_14", externalId: GTIN_1 },
        ],
      },
    );
    expect(crossCategoryGtin.rank).toBe("likely");
    expect(crossCategoryGtin.codes).toContain("product_category_conflict");

    const crossCategoryFuzzy = evaluatePair(
      { categoryId: CAT_A, name: "Merino Wool Crew Socks" },
      { categoryId: CAT_B, name: "Merino Wool Crew" },
    );
    expect(crossCategoryFuzzy.rank).toBe("none");

    const unstatedVintage = evaluatePair(
      {
        name: "Synthetic Estate Pinot",
        attributes: { vintage: "2022" },
        ratingProfile: "wine",
        externalIds: [{ source: "gtin", kind: "gtin_14", externalId: GTIN_1 }],
      },
      {
        name: "Synthetic Estate Pinot",
        attributes: {},
        ratingProfile: "wine",
        externalIds: [
          { source: "upcitemdb", kind: "gtin_14", externalId: GTIN_1 },
        ],
      },
    );
    expect(unstatedVintage.rank).toBe("likely");
    expect(unstatedVintage.codes).toContain("product_unstated_variant");
  });
});
