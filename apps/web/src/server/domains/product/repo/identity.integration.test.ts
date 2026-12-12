import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  deleteProducts,
  readProductById,
  updateProduct,
} from "~/server/domains/product/repo/crud";
import {
  findProductByGtin,
  findProductByNameWithBrandClaim,
} from "~/server/domains/product/repo/lookup";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import {
  createProductFixture as createProduct,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  countProductsByFoodIdentifiers,
  findProductsByFoodIdentifiers,
} from "./lookup";

describe("product identity constraints", () => {
  const ctx = withTestDb();

  it("counts live USDA links with the same FDC and normalized barcode semantics as the product projection", async () => {
    const linked = await createProduct(
      ctx.db,
      makeProductInput({
        name: "USDA identity linked product",
        fdc_id: 880001,
        barcode: "012345678905",
      }),
      ctx.actor,
    );
    const removed = await createProduct(
      ctx.db,
      makeProductInput({
        name: "USDA identity removed product",
        fdc_id: 880001,
      }),
      ctx.actor,
    );
    await deleteProducts(ctx.db, [removed.entityId], ctx.actor);
    const lookups = [
      { kind: "fdc", fdc_id: 880001 },
      { kind: "upc", gtin_upc: "0012345678905" },
      { kind: "fdc", fdc_id: 880002 },
    ] as const;
    expect(await countProductsByFoodIdentifiers(ctx.db, lookups)).toEqual([
      1, 1, 0,
    ]);
    expect(
      (await findProductsByFoodIdentifiers(ctx.db, lookups)).map((products) =>
        products.map((product) => product.id),
      ),
    ).toEqual([[linked.id], [linked.id], []]);
    await updateProduct(
      ctx.db,
      linked.entityId,
      {
        externalIds: [
          {
            op: "remove",
            key: {
              source: "gtin",
              kind: "gtin_14",
              externalId: "00012345678905",
            },
          },
        ],
      },
      ctx.actor,
    );
    // The FDC match still selects the product; its retired barcode must not
    // count as a live link when several food identities are queried together.
    expect(await countProductsByFoodIdentifiers(ctx.db, lookups)).toEqual([
      1, 0, 0,
    ]);
    expect(
      (await findProductsByFoodIdentifiers(ctx.db, lookups)).map((products) =>
        products.map((product) => product.id),
      ),
    ).toEqual([[linked.id], [], []]);
    expect(await countProductsByFoodIdentifiers(ctx.db, [])).toEqual([]);
  });

  it("preserves model identity and rejects name, GTIN, and external-ID collisions", async () => {
    const canonical = await createProduct(
      ctx.db,
      makeProductInput({
        name: "Identity Drill",
        brandId: await findOrCreateVendor(ctx.db, "Acme"),
        model: "ID-100",
        barcode: "077089850017",
        externalIds: [
          {
            source: "amazon",
            kind: "asin",
            externalId: "B0IDENTITY1",
            url: null,
          },
        ],
      }),
      ctx.actor,
    );

    expect((await readProductById(ctx.db, canonical.entityId)).model).toBe(
      "ID-100",
    );
    await expect(
      createProduct(
        ctx.db,
        makeProductInput({
          name: "Identity Drill",
          brandId: await findOrCreateVendor(ctx.db, "Acme"),
          model: "ID-200",
          barcode: "123456789012",
        }),
        ctx.actor,
      ),
    ).rejects.toThrow(new RegExp(`already exists: ${canonical.id}`));

    await expect(
      createProduct(
        ctx.db,
        makeProductInput({
          name: "Encoded Identity Drill",
          brandId: await findOrCreateVendor(ctx.db, "Other"),
          barcode: "0077089850017",
        }),
        ctx.actor,
      ),
    ).rejects.toThrow(
      new RegExp(
        `gtin/gtin_14/00077089850017 already belongs to ${canonical.id}`,
      ),
    );

    await expect(
      createProduct(
        ctx.db,
        makeProductInput({
          name: "External Identity Drill",
          brandId: await findOrCreateVendor(ctx.db, "Other"),
          externalIds: [
            {
              source: "amazon",
              kind: "asin",
              externalId: "B0IDENTITY1",
              url: null,
            },
          ],
        }),
        ctx.actor,
      ),
    ).rejects.toThrow(new RegExp(`already belongs to ${canonical.id}`));

    const found = await findProductByGtin(ctx.db, "0077089850017");
    expect(found?.id).toBe(canonical.id);
    expect(found?.primaryGtin).toBe("00077089850017");
  });
});

describe("product name lookup", () => {
  const ctx = withTestDb();

  it("matches a name containing LIKE wildcards literally", async () => {
    await createProduct(
      ctx.db,
      makeProductInput({ name: "Shelf AxB bracket" }),
      ctx.actor,
    );

    expect(
      await findProductByNameWithBrandClaim(ctx.db, "Shelf A_B bracket", null),
    ).toBeNull();
    expect(
      await findProductByNameWithBrandClaim(ctx.db, "shelf axb BRACKET", null),
    ).toMatchObject({ name: "Shelf AxB bracket" });
  });
});
