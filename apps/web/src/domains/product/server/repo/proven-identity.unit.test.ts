import { parseEntityId } from "@cubby/schemas/identifiers";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";

import {
  evaluateProvenIdentityMatch,
  extractOrderLineStructuredFields,
  extractOrderLineStructuredIdentity,
  extractUnambiguousTitleModel,
  findProvenProducts,
  normalizeExactColor,
  normalizeProvenModel,
  provenStructuredKey,
  stripBrandFromText,
  type ProvenIdentityFields,
} from "./proven-identity";

const BRAND_TRAIL = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000301",
);
const BRAND_OTHER = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000302",
);
const CAT_JACKETS = parseEntityId(
  "productCategory",
  "00000000-0000-4000-8000-000000000401",
);
const CAT_PANTS = parseEntityId(
  "productCategory",
  "00000000-0000-4000-8000-000000000402",
);
// Synthetic check-digit-valid barcode (GTIN-14 of UPC 036000291452).
const GTIN = "00036000291452";

const jacket = (
  overrides: Partial<ProvenIdentityFields> = {},
): ProvenIdentityFields => ({
  name: "Summit Shell Jacket",
  brandId: BRAND_TRAIL,
  categoryId: CAT_JACKETS,
  model: "RIDGE-AR",
  color: "Black",
  size: "M",
  ...overrides,
});

describe("normalizeProvenModel", () => {
  it.each([
    ["RIDGE-AR", "ridgear"],
    ["A-1234", "a1234"],
    ["A1234", "a1234"],
    ["84212", "84212"],
    [" xs 2 ", "xs2"],
  ])("normalizes %s to %s", (raw, expected) => {
    expect(normalizeProvenModel(raw)).toBe(expected);
  });

  it.each([null, undefined, "", "  ", "-", "A"])(
    "returns null for %s",
    (raw) => {
      expect(normalizeProvenModel(raw)).toBeNull();
    },
  );
});

describe("order line identity regressions", () => {
  it.each(["Jacket (M)", "Jacket-M", "Jacket - M"])(
    "finds explicitly delimited size in %s",
    (title) => {
      expect(extractOrderLineStructuredFields({ title }).size).toBe("m");
    },
  );

  it.each([
    ["Water 500 ml", null],
    ["Water AB-123 500 mL", "AB-123"],
    ["Water 12 × 8 fl oz AB-123", "AB-123"],
  ])(
    "drops the entire quantity from %s before finding its model",
    (title, model) => {
      expect(extractOrderLineStructuredFields({ title }).model).toBe(model);
    },
  );

  it.each([
    ["1,000 ml", "1 L", true],
    ["1/2 lb", "0.5 lb", true],
    ["1/2 lb", "12 lb", false],
    ["12 × 8 oz", "128 oz", false],
  ] as const)("compares structured size %s with %s", (left, right, proven) => {
    const incoming = jacket({ size: left });
    const candidate = jacket({ size: right });
    expect(evaluateProvenIdentityMatch(incoming, candidate).proven).toBe(
      proven,
    );
  });

  it.each([
    ["1/2 lb", "12 lb"],
    ["12 × 8 oz", "128 oz"],
  ])(
    "keeps different quantities %s and %s in distinct candidate buckets",
    (left, right) => {
      expect(provenStructuredKey(jacket({ size: left }))).not.toBe(
        provenStructuredKey(jacket({ size: right })),
      );
    },
  );

  it("requires a unique live Vendor for an explicit seller alias", async () => {
    const seller = { id: BRAND_TRAIL, name: "Workshop", aliases: ["Trail"] };
    const query = vi.fn().mockResolvedValue({
      rows: [
        [seller.id, seller.name],
        [BRAND_OTHER, "Trail"],
      ],
    });
    const client = drizzle({ client: { query } as never });
    const db = createDatabase(() => ({
      client,
      withConnection: (fn) => fn(client),
    }));

    const explicit = { title: "Trail Jacket", brand: "Trail" };
    expect(
      await extractOrderLineStructuredIdentity(db, explicit, seller),
    ).toMatchObject({
      brandId: null,
      brandName: "Trail",
    });
    expect(query).toHaveBeenCalledTimes(1);

    query.mockResolvedValueOnce({ rows: [[seller.id, seller.name]] });
    expect(
      await extractOrderLineStructuredIdentity(db, explicit, seller),
    ).toMatchObject({
      brandId: seller.id,
      brandName: seller.name,
    });
    expect(
      await extractOrderLineStructuredIdentity(
        db,
        { title: explicit.title },
        seller,
      ),
    ).toMatchObject({
      brandId: seller.id,
      brandName: seller.name,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("looks up structured candidates by brand for an exact numeric color code", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = drizzle({ client: { query } as never });
    const db = createDatabase(() => ({
      client,
      withConnection: (fn) => fn(client),
    }));
    const input = jacket({ color: "001" });

    expect(evaluateProvenIdentityMatch(input, input).proven).toBe(true);
    expect(await findProvenProducts(db, input)).toMatchObject({
      status: "none",
    });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("extractUnambiguousTitleModel", () => {
  it("returns the single remaining model token", () => {
    expect(extractUnambiguousTitleModel("Summit Shell Jacket A-1234")).toBe(
      "A-1234",
    );
    expect(extractUnambiguousTitleModel("Trail Pant 84212 Slate")).toBe(
      "84212",
    );
  });

  it("drops quantities, waist/inseam sizes, alpha sizes and years", () => {
    expect(
      extractUnambiguousTitleModel("Denim Pant 32x30 W32 L30 2024 Edition"),
    ).toBeNull();
    expect(
      extractUnambiguousTitleModel("Trail Mix 12oz 3-Pack 2XL Bag TM-500"),
    ).toBe("TM-500");
  });

  it("refuses ambiguous titles with several model tokens", () => {
    expect(extractUnambiguousTitleModel("Kit A-1234 with B-5678")).toBeNull();
    expect(extractUnambiguousTitleModel("Plain Cotton Tee")).toBeNull();
  });
});

describe("extractOrderLineStructuredFields", () => {
  const brandSeller = { name: "Northpeak", aliases: ["Northpeak Outfitters"] };
  const retailer = { name: "Wide Retail Co", issuerSource: "wide-retail" };

  it("treats the seller as brand only when the title names it", () => {
    const direct = extractOrderLineStructuredFields(
      { title: "Northpeak Nano Fleece Jacket - Black / M" },
      brandSeller,
    );
    expect(direct.sellerNamedInTitle).toBe(true);
    expect(direct.brandName).toBe("Northpeak");
    expect(direct.color).toBe("black");
    expect(direct.size).toBe("m");

    const reseller = extractOrderLineStructuredFields(
      { title: "Northpeak Nano Fleece Jacket - Black / M" },
      retailer,
    );
    expect(reseller.sellerNamedInTitle).toBe(false);
    expect(reseller.brandName).toBeNull();
  });

  it("keeps explicit fields over title fallbacks", () => {
    const fields = extractOrderLineStructuredFields(
      {
        title: "Shell Jacket Black M X-100",
        brand: "Northpeak",
        model: "RIDGE-AR",
        color: "Heather Grey",
        size: "L",
        sizeSystem: "alpha",
      },
      retailer,
    );
    expect(fields).toMatchObject({
      explicitBrand: "Northpeak",
      brandName: "Northpeak",
      model: "RIDGE-AR",
      color: "Heather Grey",
      size: "L",
      sizeSystem: "alpha",
    });
  });

  it("types verified identifiers by kind without guessing", () => {
    const fields = extractOrderLineStructuredFields(
      {
        title: "Northpeak Shell Jacket",
        sku: "036000291452",
        productUrl: "https://www.amazon.com/dp/B0ABCDEFGH",
        externalIds: [
          { source: "gtin", kind: "gtin_14", externalId: "036000291453" },
          {
            source: "northpeak",
            kind: "manufacturer_part",
            externalId: "NP-1",
          },
        ],
      },
      retailer,
    );
    // The invalid-check-digit barcode is dropped; the SKU barcode is kept.
    expect(fields.gtins).toEqual([GTIN]);
    expect(fields.asins).toEqual(["B0ABCDEFGH"]);
    expect(fields.manufacturerParts).toEqual([
      { source: "northpeak", externalId: "NP-1" },
    ]);
    // A barcode SKU is not also an issuer SKU.
    expect(fields.issuerSkus).toEqual([]);

    const plainSku = extractOrderLineStructuredFields(
      { title: "Shell Jacket", sku: "WR-778" },
      retailer,
    );
    expect(plainSku.gtins).toEqual([]);
    expect(plainSku.asins).toEqual([]);
    expect(plainSku.issuerSkus).toEqual([
      { source: "wide-retail", externalId: "WR-778" },
    ]);
    // A retailer SKU is never blindly promoted to a manufacturer part number.
    expect(plainSku.manufacturerParts).toEqual([]);
  });

  it("strips brand names only on whole-word boundaries", () => {
    expect(stripBrandFromText("Alo Yoga Legging", "Alo")).toBe("Yoga Legging");
    expect(stripBrandFromText("Analog Halo Watch", "Alo")).toBe(
      "Analog Halo Watch",
    );
  });
});

describe("evaluateProvenIdentityMatch", () => {
  it("proves brand + model + color + size with normalized spellings", () => {
    const match = evaluateProvenIdentityMatch(
      jacket({ color: "Heather Grey" }),
      jacket({
        name: "Ridge AR Jacket",
        model: "ridge ar",
        color: "heather gray",
        size: "Medium",
      }),
    );
    expect(match).toMatchObject({
      proven: true,
      basis: "brand_model_color_size",
      variantConflict: false,
    });
  });

  it("refuses shade, compound-color order, fit, and size-system mismatches", () => {
    expect(normalizeExactColor("Light Blue")).not.toBe(
      normalizeExactColor("Dark Blue"),
    );
    expect(normalizeExactColor("Black/White")).not.toBe(
      normalizeExactColor("White/Black"),
    );
    expect(normalizeExactColor("Off-White")).toBe(
      normalizeExactColor("off white"),
    );

    expect(
      evaluateProvenIdentityMatch(
        jacket({ color: "Light Blue" }),
        jacket({ color: "Dark Blue" }),
      ),
    ).toMatchObject({ proven: false, variantConflict: true });

    expect(
      evaluateProvenIdentityMatch(
        jacket({ color: "Black/White" }),
        jacket({ color: "White/Black" }),
      ),
    ).toMatchObject({ proven: false, variantConflict: true });

    expect(
      evaluateProvenIdentityMatch(
        jacket({ fit: "Slim" }),
        jacket({ fit: "Relaxed" }),
      ),
    ).toMatchObject({ proven: false, variantConflict: true });

    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "8", sizeSystem: "US" }),
        jacket({ size: "8", sizeSystem: "UK" }),
      ),
    ).toMatchObject({ proven: false, variantConflict: true });
  });

  it("lets a verified GTIN ignore noisy title-scraped color/size words when structured fields are empty", () => {
    const colorMatch = evaluateProvenIdentityMatch(
      { name: "365 Spicy Black Beans 15 oz", gtins: [GTIN] },
      { name: "365 Organic White Beans 15 oz", gtins: [GTIN] },
    );
    expect(colorMatch).toMatchObject({
      proven: true,
      basis: "gtin",
      variantConflict: false,
    });

    const sizeMatch = evaluateProvenIdentityMatch(
      { name: "Synthetic Small Parts Organizer", gtins: [GTIN] },
      { name: "Synthetic Large Parts Organizer", gtins: [GTIN] },
    );
    expect(sizeMatch).toMatchObject({
      proven: true,
      basis: "gtin",
      variantConflict: false,
    });
  });

  it.each(["model", "color", "size", "brandId"] as const)(
    "does not prove when %s is missing on one side",
    (missing) => {
      const match = evaluateProvenIdentityMatch(
        jacket(),
        jacket({ [missing]: null }),
      );
      expect(match.proven).toBe(false);
      expect(match.basis).toBeNull();
    },
  );

  it.each<[string, Partial<ProvenIdentityFields>]>([
    ["brand", { brandId: BRAND_OTHER }],
    ["category", { categoryId: CAT_PANTS }],
    ["model", { model: "RIDGE-LT" }],
    ["color", { color: "Cream" }],
    ["size", { size: "L" }],
  ])("blocks a shared GTIN on a %s conflict", (conflict, overrides) => {
    const match = evaluateProvenIdentityMatch(
      jacket({ gtins: [GTIN] }),
      jacket({ ...overrides, gtins: [GTIN] }),
    );
    expect(match.proven).toBe(false);
    expect(match.variantConflict).toBe(true);
    expect(match.conflicts).toContain(conflict);
  });

  it("doesn't merge stored Products whose stated attributes differ or are unknown", () => {
    const match = (a: string | null, b: string | null) =>
      evaluateProvenIdentityMatch(
        ...([a, b].map((edition) =>
          jacket({ gtins: [GTIN], attributes: edition ? { edition } : {} }),
        ) as [ProvenIdentityFields, ProvenIdentityFields]),
      );
    expect(match("First", "first ").proven).toBe(true);
    for (const other of ["Second", null])
      expect(match("First", other)).toMatchObject({
        proven: false,
        conflicts: ["attributes"],
      });
  });

  it("needs evidence to name the variant of a Product whose category has them", () => {
    const stored = (vintage?: string): ProvenIdentityFields => ({
      name: "Synthetic Red",
      gtins: [GTIN],
      attributes: vintage ? { vintage } : {},
      ratingProfile: "wine",
    });
    const line = (name: string) => ({ name, gtins: [GTIN] });
    expect(
      evaluateProvenIdentityMatch(line("Synthetic Red"), stored("2018")),
    ).toMatchObject({ proven: false, variantUnstated: true });
    expect(
      evaluateProvenIdentityMatch(line("Synthetic Red 2018"), stored("2018")),
    ).toMatchObject({ proven: true, variantUnstated: false });
    // An ordinary Product's barcode still settles it, whatever facts it states.
    for (const ordinary of [
      stored(),
      { ...stored("2018"), ratingProfile: null },
    ])
      expect(
        evaluateProvenIdentityMatch(line("Synthetic Red"), ordinary).proven,
      ).toBe(true);
    // Sharing nothing isn't an unanswered question.
    expect(
      evaluateProvenIdentityMatch({ name: "Synthetic Red" }, stored("2018")),
    ).toMatchObject({ proven: false, variantUnstated: false });
  });

  it("proves a shared GTIN across encodings and lets it outrank title quantity", () => {
    const match = evaluateProvenIdentityMatch(
      { name: "Trail Mix Original 12 oz", gtins: ["036000291452"] },
      { name: "Trail Mix Original 16 oz", gtins: [GTIN] },
    );
    expect(match).toMatchObject({
      proven: true,
      basis: "gtin",
      matchedIdentifier: `gtin_14:${GTIN}`,
    });
  });

  it("proves shared ASINs and manufacturer parts as exact variant ids", () => {
    expect(
      evaluateProvenIdentityMatch(
        { name: "Shell", asins: ["b0abcdefgh"] },
        { name: "Jacket", asins: ["B0ABCDEFGH"] },
      ),
    ).toMatchObject({ proven: true, basis: "exact_variant_id" });
    expect(
      evaluateProvenIdentityMatch(
        {
          name: "Shell",
          manufacturerParts: [{ source: "northpeak", externalId: "NP-1" }],
        },
        {
          name: "Jacket",
          manufacturerParts: [{ source: "NorthPeak", externalId: "np-1" }],
        },
      ),
    ).toMatchObject({ proven: true, basis: "exact_variant_id" });
  });

  it("abstains on conflicting verified barcodes even with a shared ASIN", () => {
    const asins = ["B0ABCDEFGH"];
    expect(
      evaluateProvenIdentityMatch(
        { name: "Foxtail Oat Mix", asins, gtins: [GTIN] },
        { name: "Foxtail Oat Mix", asins, gtins: ["012345678905"] },
      ),
    ).toMatchObject({ proven: false, conflicts: ["GTIN"] });
  });

  it("abstains on different serving counts with the same structured identity", () => {
    expect(
      evaluateProvenIdentityMatch(
        jacket({ name: "Foxtail Oat Mix 8 servings" }),
        jacket({ name: "Foxtail Oat Mix 16 servings" }),
      ),
    ).toMatchObject({ proven: false, conflicts: ["net quantity"] });
  });

  it("requires name corroboration for a shared issuer SKU", () => {
    const sku = [{ source: "wide-retail", externalId: "WR-778" }];
    expect(
      evaluateProvenIdentityMatch(
        { name: "Shell Jacket", issuerSkus: sku },
        { name: "Camp Stove", issuerSkus: sku },
      ).proven,
    ).toBe(false);
    expect(
      evaluateProvenIdentityMatch(
        { name: "Shell Jacket", issuerSkus: sku },
        { name: "Stove", aliases: ["shell jacket"], issuerSkus: sku },
      ),
    ).toMatchObject({ proven: true, basis: "exact_variant_id" });
  });

  it("never proves on name alone", () => {
    expect(
      evaluateProvenIdentityMatch(
        { name: "Summit Shell Jacket", brandId: BRAND_TRAIL },
        { name: "Summit Shell Jacket", brandId: BRAND_TRAIL },
      ).proven,
    ).toBe(false);
  });
});

describe("provenStructuredKey", () => {
  it("keys equal structured identities alike and needs all four fields", () => {
    const key = provenStructuredKey(jacket());
    expect(key).not.toBeNull();
    expect(key).toBe(
      provenStructuredKey(
        jacket({ model: "ridge ar", color: "black", size: "Medium" }),
      ),
    );
    expect(provenStructuredKey(jacket({ size: null }))).toBeNull();
  });

  it("distinguishes shoe scales, gendered US scales, non-standard widths, and compound tags", () => {
    // US M 8 vs US W 8 conflict on same number.
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "US M 8" }),
        jacket({ size: "US W 8" }),
      ),
    ).toMatchObject({ proven: false, conflicts: ["size"] });

    // Non-standard width (`Wide` / `EE`) never merges with standard width, while `M`/`D` stays standard.
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "US 9 Wide" }),
        jacket({ size: "US 9" }),
      ),
    ).toMatchObject({ proven: false, conflicts: ["size"] });
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "US 9 M" }),
        jacket({ size: "US 9" }),
      ).proven,
    ).toBe(true);
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "US 9 2E" }),
        jacket({ size: "US 9 EE" }),
      ).proven,
    ).toBe(true);

    // IT / FR / AU / DE scales are recognized without conflicting across different physical scales.
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "IT 38" }),
        jacket({ size: "IT 39" }),
      ),
    ).toMatchObject({ proven: false, conflicts: ["size"] });
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "IT 38" }),
        jacket({ size: "US 8" }),
      ),
    ).toMatchObject({ proven: false, variantConflict: false });

    // Compact `M8` does not invent `US`, and compound labels preserve their slash boundary.
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "M8" }),
        jacket({ size: "US 8" }),
      ).proven,
    ).toBe(false);
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "EU 38/39" }),
        jacket({ size: "EU 38" }),
      ).proven,
    ).toBe(false);

    // Title extraction preserves dual-size slashes and widths even before trailing punctuation.
    for (const title of [
      "Synthetic Sandal Size IT 38/39",
      "Synthetic Sandal Size IT 38 / 39.",
    ]) {
      expect(
        evaluateProvenIdentityMatch(
          jacket({ name: title, size: null }),
          jacket({ name: "Synthetic Sandal", size: "IT 38" }),
        ).proven,
      ).toBe(false);
    }
    for (const title of [
      "Synthetic Runner Size US W 8 4E",
      "Synthetic Runner Size US W 8 4E.",
      "Synthetic Runner Size US W 8 Wide.",
    ]) {
      expect(
        evaluateProvenIdentityMatch(
          jacket({ name: title, size: null }),
          jacket({ name: "Synthetic Runner", size: "US W 8" }),
        ),
      ).toMatchObject({ proven: false, conflicts: ["size"] });
    }

    // Consumable quantity equivalence remains intact (`16 oz` vs `1 lb`).
    expect(
      evaluateProvenIdentityMatch(
        jacket({ size: "16 oz" }),
        jacket({ size: "1 lb" }),
      ).proven,
    ).toBe(true);
  });
});
