import { eq, inArray } from "drizzle-orm";
import { taxonomyId } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { expense, price, product } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createInventoryFixture,
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { kitValueReport } from "./kit-value";
import { mergeProducts } from "./merge";
import { loadExactPaidPrices, loadProductPriceSum } from "./pricing";
import {
  attachProductComponents,
  detachProductComponents,
} from "./product-components";

// Failure modes: the split creates or loses money; one unpriced part skews the
// others; a later or estimated price rewrites an old kit; a stored part price
// survives a Price edit; a part of a bought kit reads as never purchased.
describe("kit cost split", () => {
  const ctx = withTestDb();
  const add = (name: string) =>
    insertFieldsFixture(ctx.db, "product", { name: `Synthetic ${name}` });
  type Seeded = Awaited<ReturnType<typeof add>>;
  const kitOf = async (kit: Seeded, parts: [Seeded, number][]) => {
    await attachProductComponents(
      ctx.db,
      kit.id,
      parts.map(([part, quantity]) => ({ productId: part.id, quantity })),
      ctx.actor,
    );
  };
  const buy = (item: Seeded, dollars: number, date = "2026-03-14") =>
    insertManyWithShortcode(ctx.db, "expense", [
      {
        name: "Synthetic acquisition",
        date,
        cost: BigInt(dollars * 100),
        projectId: null,
        productId: item.id,
        productQuantity: 1,
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        future: false,
      },
    ]);
  // Commands are parsed at runtime, as the transport parses them.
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
    item: Seeded,
    dollars: number,
    overrides: Record<string, unknown> = {},
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "price",
        data: {
          productId: item.shortcode,
          vendorId: null,
          seenOn: "2026-03-14",
          price: dollars,
          amount: { value: 1, unit: "each" },
          estimated: false,
          sourceUrl: "https://example.com/part",
          ...overrides,
        },
      }),
    ).item.id;
  const costs = async (...items: Seeded[]) => {
    const prices = await loadExactPaidPrices(
      ctx.db,
      items.map(({ id }) => id),
    );
    return items.map(({ id }) => {
      const value = prices.get(id);
      return value == null ? null : Math.round(value * 100) / 100;
    });
  };

  it("splits by count until every part has a price, then by price without losing money", async () => {
    const [kit, tool, bits] = [
      await add("kit"),
      await add("tool"),
      await add("bits"),
    ];
    await kitOf(kit, [
      [tool, 1],
      [bits, 2],
    ]);
    await buy(kit, 90);
    expect(await costs(tool, bits)).toEqual([30, 30]);

    await quote(tool, 100);
    expect(await costs(tool, bits)).toEqual([30, 30]);
    // A price for a different unit cannot be weighed against a count.
    await quote(bits, 5, { amount: { value: 100, unit: "g" } });
    expect(await costs(tool, bits)).toEqual([30, 30]);

    // Ten for $100 is $10 each: weights 100 and 2 x 10.
    await quote(bits, 100, { amount: { value: 10, unit: "each" } });
    expect(await costs(tool, bits)).toEqual([75, 7.5]);

    const report = await kitValueReport(ctx.db, kit.id);
    expect(report[0]).toMatchObject({
      figures: [
        { label: "Kit cost", value: 90 },
        { label: "Bought separately", value: 120 },
        { label: "Saved", value: 30 },
      ],
    });
  });

  it("uses the price nearest the kit's purchase, and an estimate only alone", async () => {
    const [kit, tool, bits] = [
      await add("kit"),
      await add("tool"),
      await add("bits"),
    ];
    await kitOf(kit, [
      [tool, 1],
      [bits, 1],
    ]);
    await buy(kit, 100, "2024-06-01");
    await quote(bits, 100, { seenOn: "2024-06-01" });
    await quote(tool, 300, { seenOn: "2024-06-01", estimated: true });
    expect(await costs(tool, bits)).toEqual([75, 25]);
    await quote(tool, 900, { seenOn: "2026-01-01" });
    expect(await costs(tool, bits)).toEqual([90, 10]);
    await quote(tool, 100, { seenOn: "2024-07-01" });
    expect(await costs(tool, bits)).toEqual([50, 50]);
  });

  it("reweighs nested kits and leaves out a deleted part", async () => {
    const [outer, inner, tool, bits, charger] = [
      await add("outer"),
      await add("inner"),
      await add("tool"),
      await add("bits"),
      await add("charger"),
    ];
    await kitOf(outer, [
      [inner, 1],
      [charger, 1],
    ]);
    await kitOf(inner, [
      [tool, 1],
      [bits, 1],
    ]);
    await buy(outer, 100);
    await quote(inner, 80);
    await quote(charger, 20);
    await quote(tool, 60);
    await quote(bits, 20);
    expect(await costs(charger, inner, tool, bits)).toEqual([20, 80, 60, 20]);
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, bits.id));
    expect(await costs(charger, tool)).toEqual([20, 80]);
  });

  it("leaves a deleted part's own price alone when the kit cannot weigh it", async () => {
    const [kit, tool, gone, emptied, only] = [
      await add("kit"),
      await add("tool"),
      await add("gone"),
      await add("emptied kit"),
      await add("only part"),
    ];
    await kitOf(kit, [
      [tool, 1],
      [gone, 1],
    ]);
    await kitOf(emptied, [[only, 1]]);
    await quote(tool, 80);
    await buy(kit, 100);
    await buy(emptied, 100);
    await buy(gone, 50);
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(inArray(product.id, [gone.id, only.id]));
    expect(await costs(tool, gone, only)).toEqual([100, 50, null]);
  });

  it("refuses a price too large to read back", async () => {
    await expect(quote(await add("tool"), 2_000_000_000_000)).rejects.toThrow(
      /wire range/,
    );
  });

  it("refreshes stored part prices when a Price is added, edited, deleted or merged", async () => {
    const [kit, tool, bits, duplicate] = [
      await add("kit"),
      await add("tool"),
      await add("bits"),
      await add("duplicate"),
    ];
    await kitOf(kit, [
      [tool, 1],
      [bits, 1],
    ]);
    await buy(kit, 100);
    /** What lists read: the published value, not a fresh calculation. */
    const stored = async (item: Seeded) => {
      await drainFixtureDerivedWrites(ctx.db);
      return loadProductPriceSum(ctx.db, eq(product.id, item.id));
    };
    expect(await stored(bits)).toBe(50);
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 20000n })
      .where(eq(expense.productId, kit.id));
    expect(await stored(bits)).toBe(100);
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 10000n })
      .where(eq(expense.productId, kit.id));

    const toolPrice = await quote(tool, 75);
    await quote(duplicate, 25);
    expect(await stored(bits)).toBe(50);
    await mergeProducts(
      ctx.db,
      { keepId: bits.shortcode, mergeIds: [duplicate.shortcode] },
      ctx.actor,
    );
    expect(await stored(bits)).toBe(25);
    expect(await stored(tool)).toBe(75);

    await kernel({
      action: "update",
      entity: "price",
      id: toolPrice,
      data: { price: 100 },
    });
    expect(
      await kernel({
        action: "get",
        entity: "price",
        id: toolPrice,
        missing: "error",
      }),
    ).toMatchObject({
      item: {
        price: 100,
        amount: { value: 1, unit: "each" },
        fields: {
          unitPrice: {
            result: {
              decision: { outcome: { kind: "value", value: "$100 / each" } },
            },
          },
        },
      },
    });
    expect(await stored(bits)).toBe(20);
    expect(
      await getDb(ctx.db)
        .select({ price: price.price, amount: price.amountValue })
        .from(price)
        .where(eq(price.productId, tool.id)),
    ).toEqual([{ price: 10000n, amount: 1 }]);

    await kernel({
      action: "delete",
      entity: "price",
      ids: [toolPrice],
    });
    expect(await stored(bits)).toBe(50);
  });

  it("ignores $0 saved Prices in kit splits", async () => {
    const [kit, tool, bits] = [
      await add("zero-price kit"),
      await add("zero-price tool"),
      await add("zero-price bits"),
    ];
    await kitOf(kit, [
      [tool, 1],
      [bits, 2],
    ]);
    await buy(kit, 90);
    await quote(tool, 100);
    // A $0 Price means free and weighs nothing, so the kit stays split by count.
    await quote(bits, 0, { seenOn: "2026-03-14" });
    expect(await costs(tool, bits)).toEqual([30, 30]);

    // If a positive Price also exists, the $0 Price is skipped and the positive Price weighs the split.
    await quote(bits, 10, { seenOn: "2026-03-10" });
    expect(await costs(tool, bits)).toEqual([75, 7.5]);
  });

  it("does not claim savings for a kit that was never bought, even with saved Prices and a typed-in price", async () => {
    const [kit, tool, bits] = [
      await add("unbought kit"),
      await add("unbought tool"),
      await add("unbought bits"),
    ];
    await kitOf(kit, [
      [tool, 1],
      [bits, 2],
    ]);
    await getDb(ctx.db)
      .update(product)
      .set({ price: 90 })
      .where(eq(product.id, kit.id));
    await quote(kit, 90);
    await quote(tool, 80);
    await quote(bits, 20);

    expect(await costs(kit, tool, bits)).toEqual([null, null, null]);
    const report = await kitValueReport(ctx.db, kit.id);
    expect(report[0]).toMatchObject({
      figures: [
        { label: "Kit cost", value: null },
        { label: "Bought separately", value: 120 },
        { label: "Saved", value: null },
      ],
    });
  });

  it("counts a part of a bought kit as purchased, not a part of an unbought one", async () => {
    const [kit, part, unbought, loose] = [
      await add("kit"),
      await add("part"),
      await add("unbought kit"),
      await add("loose part"),
    ];
    await kitOf(kit, [[part, 1]]);
    await kitOf(unbought, [[loose, 1]]);
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic shelf" }),
      ctx.actor,
    );
    for (const item of [part, loose])
      await createInventoryFixture(
        ctx.db,
        {
          productId: item.shortcode,
          locationId: shelf.id,
          amount: { value: 1, unit: "each" },
          placement: "stock",
        },
        ctx.actor,
      );
    /** The published score, so a missed refresh fails here. */
    const gaps = async (item: Seeded) => {
      await drainFixtureDerivedWrites(ctx.db);
      return (await loadDataQualities(ctx.db, "product", [item.id], "stored"))
        .get(item.id)
        ?.gaps.map(({ check }) => check);
    };
    expect(await gaps(part)).toContain("product_unpurchased");
    await buy(kit, 10);
    expect(await gaps(part)).not.toContain("product_unpurchased");
    expect(await gaps(loose)).toContain("product_unpurchased");
    // The unbought kit goes into a bought one, comes out, then goes back in
    // before the bought kit is filed as a service.
    await kitOf(kit, [[unbought, 1]]);
    expect(await gaps(loose)).not.toContain("product_unpurchased");
    await detachProductComponents(ctx.db, kit.id, [unbought.id], ctx.actor);
    expect(await gaps(loose)).toContain("product_unpurchased");
    await kitOf(kit, [[unbought, 1]]);
    expect(await gaps(loose)).not.toContain("product_unpurchased");
    await getDb(ctx.db)
      .update(product)
      .set({ categoryId: taxonomyId("services") })
      .where(eq(product.id, kit.id));
    expect(await gaps(loose)).toContain("product_unpurchased");
  });
});
