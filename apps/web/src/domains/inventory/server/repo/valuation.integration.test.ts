import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { locationContentsValuationReport } from "~/domains/location/server/repo/report-location";
import { attachProductComponents } from "~/domains/product/server/repo/product-components";
import { getDb } from "~/server/db/helpers/core";
import { inventoryEntry } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  inventoryValuationBasis,
  loadPublishedInventoryValuations,
} from "./valuation";

describe("inventory valuation and replacement value with saved Prices", () => {
  const ctx = withTestDb();

  const kernel = (command: unknown) =>
    executeEntity(
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      entityCommandSchema.parse(command),
    );

  const quote = async (
    productCode: string,
    dollars: number,
    overrides: Record<string, unknown> = {},
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "price",
        data: {
          productId: productCode,
          vendorId: null,
          seenOn: "2026-03-10",
          price: dollars,
          amount: { value: 1, unit: "each" },
          estimated: false,
          sourceUrl: null,
          ...overrides,
        },
      }),
    ).item.id;

  const readPublished = async (
    inventoryId: Parameters<typeof loadPublishedInventoryValuations>[1][number],
  ) => {
    await drainFixtureDerivedWrites(ctx.db);
    const entry = (
      await loadPublishedInventoryValuations(ctx.db, [inventoryId])
    ).get(inventoryId)!;
    return {
      value: entry.value,
      ...inventoryValuationBasis(entry.evidence),
    };
  };

  it("keeps inventory value null when a Price is saved while updating replacementValue and the location report", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic valuation shelf" }),
      ctx.actor,
    );
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unbought wrench" }),
      ctx.actor,
    );
    const stock = await createInventoryFixture(
      ctx.db,
      {
        productId: item.id,
        locationId: shelf.id,
        amount: { value: 2, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );

    expect(await readPublished(stock.entityId)).toEqual({
      value: null,
      valuationBasis: null,
      replacementValue: null,
    });
    const beforeReport = await locationContentsValuationReport(
      ctx.db,
      shelf.entityId,
    );
    expect(
      beforeReport.blocks.some(
        (block) =>
          block.kind === "note" && block.text.includes("Replacement estimate:"),
      ),
    ).toBe(false);

    // Saving a real Price updates replacementValue without inventing a paid value.
    await quote(item.id, 15, { seenOn: "2026-03-10" });
    expect(await readPublished(stock.entityId)).toEqual({
      value: null,
      valuationBasis: null,
      replacementValue: 30,
    });
    const afterReport = await locationContentsValuationReport(
      ctx.db,
      shelf.entityId,
    );
    expect(afterReport.blocks).toContainEqual({
      kind: "note",
      text: "Replacement estimate: $30.00 for 1 of 1 items, from the latest price seen or paid.",
    });

    // A newer $0 (free) saved Price counts and gives $0 replacementValue.
    await quote(item.id, 0, { seenOn: "2026-03-15" });
    expect(await readPublished(stock.entityId)).toEqual({
      value: null,
      valuationBasis: null,
      replacementValue: 0,
    });
  });

  it("compares real saved Prices against dated receipts by date, with ties going to the saved Price, and refreshes on receipt edits", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic dated shelf" }),
      ctx.actor,
    );
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic bought lamp" }),
      ctx.actor,
    );
    const receipt = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic lamp purchase",
        date: "2026-03-01",
        cost: 20,
        productId: item.id,
        productQuantity: 2,
      }),
    );
    const stock = await createInventoryFixture(
      ctx.db,
      {
        productId: item.id,
        locationId: shelf.id,
        amount: { value: 2, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ sourceExpenseId: receipt.entityId })
      .where(eq(inventoryEntry.id, stock.entityId));

    expect(await readPublished(stock.entityId)).toEqual({
      value: 20,
      valuationBasis: "receipt",
      replacementValue: 20,
    });

    // Older real saved Price loses to the newer receipt; paid value does not change.
    await quote(item.id, 18, { seenOn: "2026-02-01" });
    expect(await readPublished(stock.entityId)).toEqual({
      value: 20,
      valuationBasis: "receipt",
      replacementValue: 20,
    });

    // Same-date tie goes to the saved Price; paid value stays $20.
    await quote(item.id, 14, { seenOn: "2026-03-01" });
    expect(await readPublished(stock.entityId)).toEqual({
      value: 20,
      valuationBasis: "receipt",
      replacementValue: 28,
    });

    // Newer real saved Price beats the older receipt; paid value stays $20.
    await quote(item.id, 25, { seenOn: "2026-04-01" });
    expect(await readPublished(stock.entityId)).toEqual({
      value: 20,
      valuationBasis: "receipt",
      replacementValue: 50,
    });

    // Updating the receipt's date, cost, and quantity refreshes inventory valuation
    // and now beats the older 2026-04-01 saved Price.
    await updateExpense(
      ctx.db,
      receipt.output.id,
      { date: "2026-05-01", cost: 36, productQuantity: 3 },
      ctx.actor,
    );
    expect(await readPublished(stock.entityId)).toEqual({
      value: 24,
      valuationBasis: "receipt",
      replacementValue: 24,
    });
  });

  it("multiplies a multipack Price before rounding to cents", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic multipack shelf" }),
      ctx.actor,
    );
    const pack = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic three-pack" }),
      ctx.actor,
    );
    const stock = await createInventoryFixture(
      ctx.db,
      {
        productId: pack.id,
        locationId: shelf.id,
        amount: { value: 3, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    await quote(pack.id, 10, { amount: { value: 3, unit: "each" } });
    expect(await readPublished(stock.entityId)).toMatchObject({
      value: null,
      replacementValue: 10,
    });
  });

  it("falls back through estimated Price, kit share, and manual Product.price", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic fallback shelf" }),
      ctx.actor,
    );
    const makeStock = async (name: string, price: number | null = null) => {
      const prod = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name, price }),
        ctx.actor,
      );
      const inv = await createInventoryFixture(
        ctx.db,
        {
          productId: prod.id,
          locationId: shelf.id,
          amount: { value: 1, unit: "each" },
          placement: "stock",
        },
        ctx.actor,
      );
      return { prod, inv };
    };

    // Estimated saved Price beats kit share and manual price, while paid value uses kit share.
    const kitA = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic kit A" }),
      ctx.actor,
    );
    const estimatedPart = await makeStock("Synthetic estimated kit part", 90);
    await attachProductComponents(
      ctx.db,
      kitA.entityId,
      [{ productId: estimatedPart.prod.entityId, quantity: 2 }],
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic kit A purchase",
        date: "2026-03-01",
        cost: 40,
        productId: kitA.id,
        productQuantity: 1,
      }),
    );
    await quote(estimatedPart.prod.id, 35, {
      seenOn: "2026-04-01",
      estimated: true,
    });
    expect(await readPublished(estimatedPart.inv.entityId)).toEqual({
      value: 20,
      valuationBasis: "kit_share",
      replacementValue: 35,
    });

    // Kit share beats manual price, even alongside a $0 free receipt (which keeps paid value at 0).
    const kitB = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic kit B" }),
      ctx.actor,
    );
    const freePlusKitPart = await makeStock("Synthetic kit-share part", 90);
    await attachProductComponents(
      ctx.db,
      kitB.entityId,
      [{ productId: freePlusKitPart.prod.entityId, quantity: 2 }],
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic kit B purchase",
        date: "2026-03-01",
        cost: 30,
        productId: kitB.id,
        productQuantity: 1,
      }),
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic free promo receipt",
        date: "2026-03-05",
        cost: 0,
        productId: freePlusKitPart.prod.id,
        productQuantity: 1,
      }),
    );
    expect(await readPublished(freePlusKitPart.inv.entityId)).toEqual({
      value: 0,
      valuationBasis: "average_paid",
      replacementValue: 15,
    });

    // Typed-in Product.price is the last fallback only, and never sets paid value.
    const manualOnly = await makeStock("Synthetic manual-only item", 42);
    expect(await readPublished(manualOnly.inv.entityId)).toEqual({
      value: null,
      valuationBasis: null,
      replacementValue: 42,
    });
  });
});
