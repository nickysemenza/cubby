import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { listProductStock } from "~/domains/inventory/server/repo/product-stock";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import {
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { getReceivingContext } from "./receiving-context.service";

// Failure modes: the read itself writes stock; a merge adds stock beyond summation.
describe("receiving context", () => {
  const ctx = withTestDb();
  const product = (name: string) =>
    createProductFixture(
      ctx.db,
      makeProductInput({ name, model: null }),
      ctx.actor,
    );
  const stockOf = async (
    entityId: Awaited<ReturnType<typeof product>>["entityId"],
    shelfName: string,
  ) => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: shelfName }),
      ctx.actor,
    );
    await createInventoryEntry(
      ctx.db,
      {
        productId: entityId,
        locationId: shelf.entityId,
        amount: { value: 1, unit: "each" },
        ownershipMode: "inherit",
        ownerLedgerPartyId: null,
      },
      ctx.actor,
    );
  };
  const totalUnits = async (
    ...ids: Awaited<ReturnType<typeof product>>["entityId"][]
  ) =>
    (await Promise.all(ids.map((id) => listProductStock(ctx.db, id))))
      .flat()
      .reduce((sum, row) => sum + row.value, 0);
  const read = (
    productId: Parameters<typeof getReceivingContext>[1]["productId"],
  ) => getReceivingContext(ctx.db, { productId });

  it("returns the Product's own live stock", async () => {
    const own = await product("Synthetic desk lamp");
    await stockOf(own.entityId, "Synthetic desk shelf");
    const context = await read(own.id);
    expect(context.stock).toMatchObject([
      {
        locationName: "Synthetic desk shelf",
        amount: { value: 1, unit: "each" },
      },
    ]);
  });

  it("serves the receiving defaults from the Product's own expectedQuantity and live stock", async () => {
    const unique = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic heirloom clock",
        model: null,
        expectedQuantity: 1,
      }),
      ctx.actor,
    );
    const fresh = await read(unique.id);
    expect(fresh).toMatchObject({
      alreadyCounted: false,
      defaultQuantity: 1,
      defaultUnit: "each",
      suggestedPlan: { kind: "create" },
    });

    await stockOf(unique.entityId, "Synthetic clock shelf");
    const stocked = await read(unique.id);
    expect(stocked).toMatchObject({
      alreadyCounted: true,
      defaultQuantity: null,
      suggestedPlan: {
        kind: "move",
        entryId: stocked.stock[0]?.id,
        fromLocationId: stocked.stock[0]?.locationId,
      },
      locationPlans: [],
    });
  });

  it("ignores installed rows and leaves stock owned by different parties for explicit selection", async () => {
    const good = await product("Synthetic wall fixture");
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic fixture shelf" }),
      ctx.actor,
    );
    const add = (
      placement: "stock" | "installed",
      ownershipMode: "inherit" | "explicit",
    ) =>
      createInventoryEntry(
        ctx.db,
        {
          productId: good.entityId,
          locationId: shelf.entityId,
          amount: { value: 1, unit: "each" },
          placement,
          ownershipMode,
          ownerLedgerPartyId: null,
        },
        ctx.actor,
      );

    await add("installed", "inherit");
    expect(await read(good.id)).toMatchObject({
      stock: [],
      alreadyCounted: false,
    });

    const first = await add("stock", "inherit");
    expect((await read(good.id)).locationPlans).toEqual([
      {
        locationId: shelf.id,
        plan: { kind: "add", entryId: first.id, unit: "each" },
      },
    ]);

    await add("stock", "explicit");
    const ambiguous = await read(good.id);
    expect(ambiguous.stock).toHaveLength(2);
    expect(ambiguous.locationPlans).toEqual([]);
  });

  it("merging a counted photo Product only sums existing stock", async () => {
    const photo = await product("Synthetic wool scarf");
    const bought = await product("Wool scarf, grey");
    await stockOf(photo.entityId, "Synthetic scarf shelf");
    await stockOf(bought.entityId, "Synthetic scarf shelf two");
    const before = await totalUnits(photo.entityId, bought.entityId);
    await mergeProducts(
      ctx.db,
      { keepId: bought.id, mergeIds: [photo.id] },
      ctx.actor,
    );
    expect(await totalUnits(photo.entityId, bought.entityId)).toBe(before);
    const survivor = await read(bought.id);
    expect(
      survivor.stock.reduce((sum, entry) => sum + entry.amount.value, 0),
    ).toBe(before);
  });
});
