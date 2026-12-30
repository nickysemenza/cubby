import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { quickCreateProductRecord } from "~/domains/product/server/repo/crud";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { price, product } from "~/server/db/schema";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  type ProductWorkflowContext,
  quickCreateProductWorkflow,
} from "./product.server";

describe("quickCreateProductWorkflow", () => {
  const ctx = withTestDb();

  afterEach(() => {
    vi.useRealTimers();
  });

  const workflowContext = (): ProductWorkflowContext => {
    const requestContext = createTestRequestContext(ctx.db, {
      auth: { userId: ctx.actor.userId },
    });
    return {
      ...requestContext,
      auth: { userId: ctx.actor.userId, sessionId: "test-session-id" },
      actorContext: ctx.actor,
      currentParty: requestContext.currentParty!,
    };
  };

  it("saves the Product with null Product.price and an estimated Price rounded to cents on the household local date", async () => {
    // 2026-07-23 02:30 UTC is still 2026-07-22 19:30 PDT in America/Los_Angeles.
    vi.useFakeTimers({
      now: new Date("2026-07-23T02:30:00.000Z"),
      toFake: ["Date"],
    });

    const created = await quickCreateProductWorkflow(workflowContext(), {
      name: "Synthetic Pour-Over Kettle",
      brandId: null,
      barcode: null,
      expectedQuantity: null,
      model: null,
      notes: null,
      price: 12.345,
      categoryId: null,
    });

    const [row] = await repositoryQueries(ctx.db)
      .select({ id: product.id, price: product.price })
      .from(product)
      .where(eq(product.shortcode, created.id));
    expect(row).toBeDefined();
    expect(row?.price).toBeNull();

    const savedPrices = await repositoryQueries(ctx.db)
      .select()
      .from(price)
      .where(eq(price.productId, row!.id));
    expect(savedPrices).toHaveLength(1);
    expect(savedPrices[0]).toMatchObject({
      vendorId: null,
      seenOn: "2026-07-22",
      price: 1235n,
      amountValue: 1,
      amountUnit: "each",
      estimated: true,
      sourceUrl: null,
      note: "Entered when the product was added.",
    });
  });

  it("allows $0 as free and saves no Price when price is missing", async () => {
    const free = await quickCreateProductWorkflow(workflowContext(), {
      name: "Synthetic Free Sample",
      brandId: null,
      barcode: null,
      expectedQuantity: null,
      model: null,
      notes: null,
      price: 0,
      categoryId: null,
    });
    const [freeRow] = await repositoryQueries(ctx.db)
      .select({ id: product.id, price: product.price })
      .from(product)
      .where(eq(product.shortcode, free.id));
    expect(freeRow?.price).toBeNull();
    const freePrices = await repositoryQueries(ctx.db)
      .select({ price: price.price, estimated: price.estimated })
      .from(price)
      .where(eq(price.productId, freeRow!.id));
    expect(freePrices).toEqual([{ price: 0n, estimated: true }]);

    const unpriced = await quickCreateProductWorkflow(workflowContext(), {
      name: "Synthetic Unpriced Tool",
      brandId: null,
      barcode: null,
      expectedQuantity: null,
      model: null,
      notes: null,
      price: null,
      categoryId: null,
    });
    const [unpricedRow] = await repositoryQueries(ctx.db)
      .select({ id: product.id, price: product.price })
      .from(product)
      .where(eq(product.shortcode, unpriced.id));
    expect(unpricedRow?.price).toBeNull();
    const unpricedPrices = await repositoryQueries(ctx.db)
      .select({ id: price.id })
      .from(price)
      .where(eq(price.productId, unpricedRow!.id));
    expect(unpricedPrices).toEqual([]);
  });

  it("rolls back the Product when the Price write fails and never turns invalid prices into $0", async () => {
    for (const invalidPrice of [
      -0.001,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const name = `Synthetic Invalid Offer ${String(invalidPrice)}`;
      await expect(
        quickCreateProductRecord(
          ctx.db,
          {
            name,
            offer: {
              price: invalidPrice,
              estimated: true,
              note: "Entered when the product was added.",
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/non-negative finite/u);

      const rows = await repositoryQueries(ctx.db)
        .select({ id: product.id })
        .from(product)
        .where(eq(product.name, name));
      expect(rows).toEqual([]);
    }

    const allPrices = await repositoryQueries(ctx.db)
      .select({ id: price.id })
      .from(price);
    expect(allPrices).toEqual([]);
  });

  it("does not save a duplicate Price when a duplicate quick-create is retried", async () => {
    const payload = {
      name: "Synthetic Duplicate Kettle",
      brandId: null,
      barcode: "071111111114",
      expectedQuantity: null,
      model: null,
      notes: null,
      price: 15,
      categoryId: null,
    };
    const first = await quickCreateProductWorkflow(workflowContext(), payload);
    await expect(
      quickCreateProductWorkflow(workflowContext(), payload),
    ).rejects.toThrow(/already belongs to/u);

    const [row] = await repositoryQueries(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, first.id));
    const savedPrices = await repositoryQueries(ctx.db)
      .select({ price: price.price })
      .from(price)
      .where(eq(price.productId, row!.id));
    expect(savedPrices).toEqual([{ price: 1500n }]);
  });
});
