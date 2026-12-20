import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  listProductsFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { productScaffold, readProduct } from "./crud";
import { loadProductPaidPrices } from "./pricing";

const priceRead = z.object({
  price: z.number().nullable(),
  pricing: z.object({
    effectivePrice: z.number().nullable(),
    derivedPrice: z.number().nullable(),
  }),
  fieldResolutions: z.object({ price: fieldResolutionSchema }),
});

// Failure modes: equal explicit values lose assignment intent; edit baselines
// receive a derived value; reset changes Expense money; detail/list disagree;
// missing history invents a price or a single aggregate-source record.
describe("Product valuation price resolution on canonical reads", () => {
  const ctx = withTestDb();

  // An unknown-cost historical acquisition (null cost, no date) carries a
  // quantity but no price: it must never become a price sample or dilute the
  // unit price of the priced lines beside it.
  it("never derives a price from an unknown-cost undated acquisition", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic historical acquisition" }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic historical stock",
        cost: null,
        date: null,
        productId: product.id,
        productQuantity: 6,
      }),
    );
    const only = priceRead.parse(await readProduct(ctx.db, product.id));
    expect(only.pricing).toEqual({ effectivePrice: null, derivedPrice: null });
    const pending = await listProductsFixture(
      ctx.db,
      { ids: [product.id], pricePresenceFilter: "none" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    expect(pending.data).toEqual([]);
    expect(pending.unresolvedCount).toBe(1);
    await drainStoredDerived(ctx.db);
    const unpriced = await listProductsFixture(
      ctx.db,
      { pricePresenceFilter: "none" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    expect(unpriced.data.map((row) => row.id)).toContain(product.id);

    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic priced purchase",
        cost: 20,
        productId: product.id,
        productQuantity: 4,
      }),
    );
    const pendingPrice = priceRead.parse(await readProduct(ctx.db, product.id));
    expect(pendingPrice.pricing.derivedPrice).toBeNull();
    await drainStoredDerived(ctx.db);
    const mixed = priceRead.parse(await readProduct(ctx.db, product.id));
    expect(mixed.pricing.derivedPrice).toBe(5);
    expect(
      await loadProductPaidPrices(
        ctx.db,
        await bindShortcodeResolver("product").all(ctx.db, [product.id]),
      ),
    ).toEqual([expect.objectContaining({ costMinor: 2000, quantity: 4 })]);
  });

  // A by-weight line (0.41 lb) is a legitimate fractional acquisition; its
  // unit count must survive detail and list reads without rounding.
  it("reads a fractional acquisition quantity without rounding", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic by-weight cheese" }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic cheese by weight",
        cost: 10.25,
        productId: product.id,
        productQuantity: 0.41,
      }),
    );
    await drainStoredDerived(ctx.db);
    const detail = await readProduct(ctx.db, product.id);
    expect(
      await loadProductPaidPrices(
        ctx.db,
        await bindShortcodeResolver("product").all(ctx.db, [product.id]),
      ),
    ).toEqual([expect.objectContaining({ costMinor: 1025, quantity: 0.41 })]);
    expect(detail?.pricing).toMatchObject({
      knownUnitCount: 0.41,
      derivedPrice: 25,
    });
    const list = await listProductsFixture(
      ctx.db,
      { nameFilter: "Synthetic by-weight cheese" },
      [],
      { pageIndex: 0, pageSize: 50 },
    );
    expect(list.data.map((row) => row.pricing.knownUnitCount)).toEqual([0.41]);
  });

  it("preserves stored overrides, expense-derived fallback and explicit reset without changing ledger cost", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic resolution clamp",
        price: 8,
      }),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic quantified clamp purchase",
        date: "2026-04-12",
        cost: 20,
        productId: product.id,
        productQuantity: 4,
      }),
    );
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const read = async () => {
      await drainStoredDerived(ctx.db);
      const detail = priceRead.parse(await readProduct(ctx.db, product.id));
      const list = await listProductsFixture(ctx.db, {}, [], {
        pageIndex: 0,
        pageSize: 50,
      });
      const row = list.data.find((candidate) => candidate.id === product.id);
      expect(priceRead.parse(row)).toEqual(detail);
      expect(row?.expenseTotal).toBe(20);
      const deferred = await productScaffold.read(ctx.db, {
        filters: { ids: [product.id] },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 50 },
        projection: Object.keys(priceRead.shape),
      });
      expect(deferred.data).toHaveLength(1);
      expect(priceRead.parse(deferred.data[0])).toEqual(detail);
      return detail;
    };
    const override = await read();
    expect(override.price).toBe(8);
    const explanation = await explainField(context, {
      entityKind: "product",
      entityId: product.id,
      field: "price",
      surface: "list",
    });
    expect(explanation.resolutionEvidence?.steps).toMatchObject([
      { rowIndex: 0, effect: "used" },
      { rowIndex: 1, effect: "overridden" },
    ]);
    expect(
      explanation.resolutionEvidence?.contributors?.[0]?.chain.rows,
    ).toMatchObject([
      {
        time: { kind: "date", value: "2026-04-12" },
        lines: [{ text: "$20 ÷ 4 units" }],
        trailing: "$5",
      },
    ]);
    expect(override.fieldResolutions.price).toEqual({
      mode: "explicit",
      storedValue: 8,
      value: 8,
      fallbackValue: 5,
      source: "manual valuation price",
      sourceEntity: null,
      matchesFallback: false,
      canReset: true,
      assignmentAllowed: true,
    });
    await executeEntity(context, {
      action: "update",
      entity: "product",
      id: product.id,
      data: { price: 5 },
    });
    expect((await read()).fieldResolutions.price).toMatchObject({
      mode: "explicit",
      storedValue: 5,
      value: 5,
      fallbackValue: 5,
      matchesFallback: true,
      canReset: true,
    });
    await executeEntity(context, {
      action: "update",
      entity: "product",
      id: product.id,
      data: { price: null },
    });
    const inherited = await read();
    expect(inherited.price).toBeNull();
    expect(inherited.fieldResolutions.price).toEqual({
      mode: "inherit",
      storedValue: null,
      value: 5,
      fallbackValue: 5,
      source: "expense-derived unit price",
      sourceEntity: null,
      matchesFallback: false,
      canReset: false,
      assignmentAllowed: true,
    });
    const missing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unpriced clamp", price: null }),
      ctx.actor,
    );
    expect(
      priceRead.parse(await readProduct(ctx.db, missing.id)).fieldResolutions
        .price,
    ).toEqual({
      mode: "inherit",
      storedValue: null,
      value: null,
      fallbackValue: null,
      source: "no valuation price",
      sourceEntity: null,
      matchesFallback: false,
      canReset: false,
      assignmentAllowed: true,
    });
    await executeEntity(context, {
      action: "update",
      entity: "product",
      id: missing.id,
      data: { price: 7 },
    });
    expect(
      priceRead.parse(await readProduct(ctx.db, missing.id)).fieldResolutions
        .price,
    ).toMatchObject({
      mode: "explicit",
      storedValue: 7,
      value: 7,
      fallbackValue: null,
      matchesFallback: false,
      canReset: true,
    });
    await executeEntity(context, {
      action: "update",
      entity: "product",
      id: missing.id,
      data: { price: null },
    });
    expect(
      priceRead.parse(await readProduct(ctx.db, missing.id)).fieldResolutions
        .price.value,
    ).toBeNull();
  });
});
