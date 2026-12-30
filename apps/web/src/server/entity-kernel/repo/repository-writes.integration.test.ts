import { spendingCategoryCreateInput } from "@cubby/schemas/entity-contracts/spendingCategory";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { TEST_USER_ID, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { inventoryRepository } from "~/domains/inventory/server/repo/repository";
import { recipeRepository } from "~/domains/recipe/server/repo/repository";
import { spendingCategoryRepository } from "~/domains/spending-category/server/repo/spending-category";
import { getDb } from "~/server/db/helpers/core";
import { decision, recipe } from "~/server/db/schema";
import {
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

describe("repository write receipts", () => {
  const ctx = withTestDb();

  it("returns the survivor's public and internal IDs when an Inventory patch folds rows", async () => {
    const context = buildKernelContext(ctx.db, testUserId(TEST_USER_ID));
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic stock" }),
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic shelf" }),
      ctx.actor,
    );
    const { create, update } = inventoryRepository.repository;
    if (!create || !update) throw new Error("Inventory writers are missing");
    const input = {
      productId: product.id,
      locationId: location.id,
      amount: { value: 1, unit: "each" as const },
      ownerLedgerPartyId: null,
    };
    const keeper = await create(context, ["id"], {
      ...input,
      ownershipMode: "inherit",
    });
    const donor = await create(context, ["id"], {
      ...input,
      ownershipMode: "explicit",
    });
    const result = await update(
      context,
      ["id"],
      inventoryRepository.schemas.id.parse(donor.output.id),
      { ownershipMode: "inherit" },
    );
    expect(donor.entityId).not.toBe(keeper.entityId);
    expect(result.entityId).toBe(keeper.entityId);
    expect(result.output).toEqual({ id: keeper.output.id });
  });

  it("records a member's choice for a suggested field that history leaves out", async () => {
    const context = buildKernelContext(ctx.db, testUserId(TEST_USER_ID));
    const { create, update } = spendingCategoryRepository.repository;
    if (!create || !update) throw new Error("Category writers are missing");
    const created = await create(
      context,
      ["id"],
      spendingCategoryCreateInput.parse({ name: "Synthetic garden supplies" }),
    );
    await update(
      context,
      ["id"],
      spendingCategoryRepository.schemas.id.parse(created.output.id),
      { emoji: "🌱" },
    );
    expect(
      await getDb(ctx.db)
        .select({ kind: decision.kind, value: decision.value })
        .from(decision)
        .where(eq(decision.slot, "emoji")),
    ).toEqual([{ kind: "set", value: "🌱" }]);
  });

  it("invalidates Recipe costing on update using the receipt's internal ID", async () => {
    const context = buildKernelContext(ctx.db, testUserId(TEST_USER_ID));
    const { create, update } = recipeRepository.repository;
    if (!create || !update) throw new Error("Recipe writers are missing");
    const created = await create(
      context,
      ["id"],
      makeRecipeInput({ name: "Synthetic stew" }),
    );
    const db = getDb(ctx.db);
    const where = eq(recipe.id, created.entityId);
    const read = async () =>
      (
        await db
          .select({ computedAt: recipe.totalsComputedAt })
          .from(recipe)
          .where(where)
      )[0];
    expect(await read()).toEqual({ computedAt: null });
    const timestamp = new Date("2026-01-01T00:00:00Z");
    await db.update(recipe).set({ totalsComputedAt: timestamp }).where(where);
    expect(await read()).toEqual({ computedAt: timestamp });
    const renamed = await update(
      context,
      ["id", "name"],
      recipeRepository.schemas.id.parse(created.output.id),
      { name: "Synthetic soup" },
    );
    expect(renamed.entityId).toBe(created.entityId);
    expect(renamed.output).toEqual({
      id: created.output.id,
      name: "Synthetic soup",
    });
    expect(await read()).toEqual({ computedAt: null });
  });
});
