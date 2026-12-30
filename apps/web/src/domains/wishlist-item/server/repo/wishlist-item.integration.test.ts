import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordPrice } from "~/domains/price/server/repo/price";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { price } from "~/server/db/schema";
import {
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { createWishlistItem, readWishlistItemById } from "./wishlist-item";

describe("wishlistItem price selection", () => {
  const ctx = withTestDb();

  it("shows the best saved Price first (real beats estimate, $0 beats typed-in), then typed-in Product.price", async () => {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Member",
    });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic Outfitter",
    });

    const addWishlist = async (productCode: string) => {
      const created = await createWishlistItem.read(
        [],
        ctx.db,
        {
          productId: productCode as Parameters<
            typeof createWishlistItem.read
          >[2]["productId"],
          ledgerPartyId: party.shortcode,
        },
        ctx.actor,
      );
      return readWishlistItemById(ctx.db, created.entityId);
    };

    // 1. Both a saved Price and a typed-in Product.price: best saved Price wins.
    //    A real Price beats a newer estimate; a 2-pack divides to per-each.
    const both = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Lantern", price: 45 }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: both.id,
        vendorId: null,
        seenOn: "2026-06-20",
        price: 39,
        amount: { value: 1, unit: "each" },
        estimated: true,
        sourceUrl: null,
        note: "Synthetic newer estimate",
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: both.id,
        vendorId: seller.shortcode,
        seenOn: "2026-06-10",
        price: 60,
        amount: { value: 2, unit: "each" },
        estimated: false,
        sourceUrl: "https://shop.example.test/lantern-pack",
        note: null,
      },
      ctx.actor,
    );
    expect((await addWishlist(both.id)).price).toBe(30);

    // 2. A saved $0 (free) Price beats a non-zero typed-in Product.price.
    const freeSaved = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Free Guide", price: 12 }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: freeSaved.id,
        vendorId: seller.shortcode,
        seenOn: "2026-06-15",
        price: 0,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: "https://shop.example.test/free-guide",
        note: null,
      },
      ctx.actor,
    );
    expect((await addWishlist(freeSaved.id)).price).toBe(0);

    // 3. Only non-each or soft-deleted saved Prices -> falls back to typed-in Product.price.
    const fallback = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Bulk Beans", price: 14.5 }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: fallback.id,
        vendorId: seller.shortcode,
        seenOn: "2026-06-15",
        price: 8,
        amount: { value: 1, unit: "lb" },
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const deletedPrice = await recordPrice(
      ctx.db,
      {
        productId: fallback.id,
        vendorId: seller.shortcode,
        seenOn: "2026-06-16",
        price: 9,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await repositoryQueries(ctx.db)
      .update(price)
      .set({ deletedAt: new Date() })
      .where(eq(price.id, deletedPrice.entityId));
    expect((await addWishlist(fallback.id)).price).toBe(14.5);

    // 4. Neither saved Price nor typed-in price (even with a past Expense) -> null.
    const boughtOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Past Kettle" }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Past Kettle purchase",
        cost: 28,
        productId: boughtOnly.id,
        productQuantity: 1,
      }),
    );
    expect((await addWishlist(boughtOnly.id)).price).toBeNull();
  });
});
