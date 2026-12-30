import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordPrice } from "~/domains/price/server/repo/price";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { productSearch } from "./crud";

/**
 * The picker's brand and category filters compile from the same declarations
 * as the Product list (#2276); its name search still reads notes and aliases.
 */
describe("product picker search", () => {
  const ctx = withTestDb();
  const page = { pageIndex: 0, pageSize: 50 };

  it("filters by declared brand and category subtree, and searches aliases", async () => {
    const parent = await createRepoEntity(ctx, "productCategory", {
      name: "Synthetic picker parent",
    });
    const child = await createRepoEntity(ctx, "productCategory", {
      name: "Synthetic picker child",
      parentId: parent.output.id,
    });
    const branded = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic picker widget",
        aliases: ["synthetic gizmo"],
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Picker Brand"),
        categoryId: child.output.id,
      }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: branded.id,
        vendorId: null,
        seenOn: "2026-01-01",
        price: 5,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const other = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic picker widget plain" }),
      ctx.actor,
    );
    const codes = async (
      filters: Parameters<typeof productSearch>[1],
    ): Promise<string[]> =>
      (await productSearch(ctx.db, filters, [], page)).data.map(
        (row) => row.id,
      );

    expect(await codes({ nameFilter: "synthetic picker widget" })).toEqual(
      expect.arrayContaining([branded.id, other.id]),
    );
    expect(await codes({ nameFilter: "synthetic gizmo" })).toEqual([
      branded.id,
    ]);
    expect(await codes({ brandFilter: "picker brand" })).toEqual([branded.id]);
    await drainStoredDerived(ctx.db);
    expect(
      await codes({
        nameFilter: "synthetic picker widget",
        pricePresenceFilter: "none",
      }),
    ).toEqual([other.id]);
    // A parent category includes its subcategories' Products.
    expect(
      await codes({
        categoryFilter: [
          parseShortcodeFor("productCategory", parent.output.id),
        ],
      }),
    ).toEqual([branded.id]);
  });
});
