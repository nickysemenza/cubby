import {
  parseEntityId,
  parseShortcodeFor,
  userId,
  type ImageId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { evaluateProvenIdentityMatch } from "~/domains/product/server/repo/proven-identity";

import {
  missingOnlyProductChanges,
  observedIdentityFromCreate,
  provenFieldsForObserved,
  storedPhotoGroupReview,
  vetoedProductIdsFor,
  type LiveProductIdentity,
} from "./converge-open-proposals";

// Synthetic, check-digit-valid GTIN-14s.
const ownedGtin = "00036000291452";
const newGtin = "00012345678905";
const foreignGtin = "04006381333931";

const brandCode = parseShortcodeFor("vendor", "VEN-4F2W");
const brandUuid = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000071",
);
const categoryCode = parseShortcodeFor("productCategory", "CAT-7K2A");

const create = {
  name: "ForgeWear Ridge Tee",
  brandId: brandCode,
  categoryId: categoryCode,
  model: "RT-200",
  size: "M",
  sizeSystem: "alpha",
  color: "Navy",
  fit: "Relaxed",
  materialComposition: "100% cotton",
  notes: "Hangtag photographed",
  tags: ["wardrobe"],
  externalIds: [
    {
      source: "gtin" as const,
      kind: "gtin_14" as const,
      externalId: ownedGtin,
    },
    { source: "gtin" as const, kind: "gtin_14" as const, externalId: newGtin },
  ],
};

const target = (
  overrides: Partial<LiveProductIdentity> = {},
): LiveProductIdentity => ({
  id: parseEntityId("product", "00000000-0000-4000-8000-000000000081"),
  shortcode: "PRD-2R7T",
  brandId: brandUuid,
  model: "RT-200",
  size: "M",
  color: "Navy",
  fit: null,
  materialComposition: null,
  careInstructions: null,
  gtins: [ownedGtin],
  ...overrides,
});

describe("open photo proposal convergence", () => {
  it("snapshots every observed create field so switching back loses nothing", () => {
    const observed = observedIdentityFromCreate({
      ...create,
      brandCreate: undefined,
    });
    expect(observed).toEqual(create);
    expect("brandCreate" in observed).toBe(false);
  });

  it("stages only fields the proven target lacks", () => {
    const changes = missingOnlyProductChanges(
      observedIdentityFromCreate(create),
      target(),
    );
    expect(changes).toEqual({
      fit: "Relaxed",
      materialComposition: "100% cotton",
      externalIds: [{ source: "gtin", kind: "gtin_14", externalId: newGtin }],
    });
  });

  it("folds legacy sizeSystem into size when the proven target lacks size", () => {
    const changes = missingOnlyProductChanges(
      observedIdentityFromCreate({ ...create, size: "38", sizeSystem: "IT" }),
      target({ size: null }),
    );
    expect(changes.size).toBe("IT 38");
  });

  it("never overwrites a held value, a held field, or another Product's barcode", () => {
    const changes = missingOnlyProductChanges(
      observedIdentityFromCreate({
        ...create,
        externalIds: [
          { source: "gtin", kind: "gtin_14", externalId: foreignGtin },
        ],
      }),
      target({ brandId: null, color: "Black", fit: "  " }),
      {
        heldFields: new Set(["fit", "brandId"]),
        foreignGtins: new Set([foreignGtin]),
      },
    );
    expect(changes.color).toBeUndefined();
    expect(changes.fit).toBeUndefined();
    expect(changes.brandId).toBeUndefined();
    expect(changes.externalIds).toBeUndefined();
    expect(changes.materialComposition).toBe("100% cotton");
  });

  it("proposes the observed Brand only for a target without one", () => {
    const changes = missingOnlyProductChanges(
      observedIdentityFromCreate(create),
      target({ brandId: null }),
    );
    expect(changes.brandId).toBe(brandCode);
  });

  it("proves an observed identity only from verified fields", () => {
    const observed = observedIdentityFromCreate(create);
    const incoming = provenFieldsForObserved(observed, {
      brandId: brandUuid,
      categoryId: null,
    });
    expect(incoming.gtins).toEqual([ownedGtin, newGtin]);
    expect(
      evaluateProvenIdentityMatch(incoming, {
        name: "Ridge Tee",
        brandId: brandUuid,
        model: "rt200",
        color: "navy",
        size: "medium",
      }),
    ).toMatchObject({ proven: true, basis: "brand_model_color_size" });
    expect(
      evaluateProvenIdentityMatch(incoming, {
        name: "Ridge Tee",
        brandId: brandUuid,
        model: "RT-200",
        color: "Navy",
        size: "L",
      }).proven,
    ).toBe(false);
  });

  it("stores Brand and category through FK columns, not codes", () => {
    const stored = storedPhotoGroupReview({
      observedName: "Ridge tee",
      unresolvedReason: null,
      stockIntent: "evidence",
      productChanges: { brandId: brandCode, categoryId: categoryCode },
      confirmation: {
        by: userId.parse("00000000-0000-4000-8000-000000000091"),
        at: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(stored.productChanges).toEqual({ brandId: null, categoryId: null });
    expect(stored.confirmation).toBeNull();
    expect(
      storedPhotoGroupReview({
        observedName: "Ridge tee",
        unresolvedReason: null,
        stockIntent: "evidence",
        productChanges: {},
      }).productChanges,
    ).toBeUndefined();
  });

  it("collects vetoed Products across a group's photo lineage", () => {
    const image = (n: number) =>
      `00000000-0000-4000-8000-00000000010${n}` as ImageId;
    const product = (n: number) =>
      `00000000-0000-4000-8000-00000000020${n}` as ProductId;
    const vetoes = new Map([
      [image(1), new Set([product(1)])],
      [image(2), new Set([product(1), product(2)])],
      [image(3), new Set([product(3)])],
    ]);
    expect(vetoedProductIdsFor(vetoes, [image(1), image(2)]).sort()).toEqual([
      product(1),
      product(2),
    ]);
  });
});
