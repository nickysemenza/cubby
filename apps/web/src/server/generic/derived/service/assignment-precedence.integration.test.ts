import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf, fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  createExpense,
  updateExpense,
} from "~/domains/expense/server/repo/crud";
import { recordPrice } from "~/domains/price/server/repo/price";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("stored price projection alignment", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

  it("keeps get, list, sort, filters, facets, and service reads aligned across stored price publication", async () => {
    const first = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic first price" }),
      ctx.actor,
    );
    const second = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic second price" }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: second.id,
        vendorId: null,
        seenOn: "2026-04-01",
        price: 7,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await drainStoredDerived(ctx.db);

    const detail = entityFieldEnvelopeSchemas.product.detail.parse(
      (
        await executeEntity(context(), {
          action: "get",
          missing: "error",
          entity: "product",
          id: second.id,
        })
      ).item,
    );
    expect(detail.fields.price).toMatchObject({
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "cached",
        decision: {
          outcome: { kind: "value", value: 7 },
          provenance: { kind: "inherited", source: { entityKind: "price" } },
        },
      },
    });
    expect(detail.fields.cost).toMatchObject({
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "cached",
        decision: {
          outcome: { kind: "value", value: { kind: "item", amount: 7 } },
        },
      },
    });
    expect(fieldValueOf(detail.fields.unitPriceDetailLabel)).toBe("$7/ea");

    const priced = await executeEntity(context(), {
      action: "list",
      entity: "product",
      filters: { ids: [first.id, second.id], pricePresenceFilter: "has" },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(priced.items.map((row) => row.id)).toEqual([second.id]);
    const completedEmpty = await executeEntity(context(), {
      action: "list",
      entity: "product",
      filters: { ids: [first.id, second.id], pricePresenceFilter: "none" },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(completedEmpty.items.map((row) => row.id)).toEqual([first.id]);
    expect(completedEmpty.meta.unresolvedCount).toBe(0);

    const facets = await (
      await listOperations("product")
    ).facets(context(), {
      filters: { ids: [first.id, second.id] },
      facetIds: ["priced"],
    });
    expect(facets.facets).toContainEqual(
      expect.objectContaining({
        id: "priced",
        kind: "values",
        options: expect.arrayContaining([
          { value: "has", count: 1 },
          { value: "none", count: 1 },
        ]),
        unresolvedCount: 0,
      }),
    );

    const service = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic uncomputed service",
        categoryId: taxonomyShortcode("services"),
      }),
      ctx.actor,
    );
    const serviceWithoutPrice = await executeEntity(context(), {
      action: "list",
      entity: "product",
      filters: { ids: [service.id], pricePresenceFilter: "none" },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(serviceWithoutPrice.items.map((row) => row.id)).toEqual([
      service.id,
    ]);
    expect(serviceWithoutPrice.meta.unresolvedCount).toBe(0);
    const selectedService = await (
      await listOperations("product")
    ).listFields(
      context(),
      {
        filters: { ids: [service.id] },
        pagination: { pageIndex: 0, pageSize: 10 },
      },
      ["id", "price"],
    );
    expect(fieldEnvelopeFor(selectedService.items[0], "price")).toEqual(
      fieldEnvelopeFor(serviceWithoutPrice.items[0], "price"),
    );
  });

  it("averages live prices while the stored valuation awaits recomputation", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic cached unit price" }),
      ctx.actor,
    );
    const expense = await createExpense(
      ctx.db,
      makeExpenseInput({ productId: product.id, cost: 26, productQuantity: 2 }),
      ctx.actor,
    );
    await drainStoredDerived(ctx.db);
    await updateExpense(ctx.db, expense.output.id, { cost: 30 }, ctx.actor);
    const detail = entityFieldEnvelopeSchemas.product.detail.parse(
      (
        await executeEntity(context(), {
          action: "get",
          entity: "product",
          id: product.id,
          missing: "error",
        })
      ).item,
    );
    expect(detail.fields.price.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
    });
    expect(fieldValueOf(detail.fields.price)).toBe(13);
    expect(fieldValueOf(detail.fields.cost)).toEqual({
      kind: "item",
      amount: 13,
      label: "$13",
    });
    expect(fieldValueOf(detail.fields.unitPriceDetailLabel)).toBe("$15/ea");
    expect(detail.fields.unitPriceDetailLabel.result).toMatchObject({
      kind: "live",
      decision: { provenance: { kind: "computed" } },
    });
    const listed = await executeEntity(context(), {
      action: "list",
      entity: "product",
      filters: { ids: [product.id] },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    const row = entityFieldEnvelopeSchemas.product.list.parse(listed.items[0]);
    expect(fieldValueOf(row.fields.unitPrice)?.natural).toEqual({
      price: 15,
      unit: "each",
    });
    const explanation = await explainField(context(), {
      entityKind: "product",
      entityId: product.id,
      field: "unitPrice",
      surface: "detail",
    });
    expect(fieldValueOf(explanation.envelope)).toBe("$15/ea");
    expect(explanation.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Average price in each unit",
          value: [{ unit: "each", price: 15, count: 1, estimated: false }],
        }),
        expect.objectContaining({
          label: "Complete unit conversion graph",
          value: expect.arrayContaining([
            expect.objectContaining({
              a: { value: 1, unit: "each" },
              b: { value: 13, unit: "dollar" },
            }),
          ]),
        }),
      ]),
    );
    await updateProduct(
      ctx.db,
      product.entityId,
      {
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 100, unit: "g" },
            source: "manual",
          },
        ],
      },
      ctx.actor,
    );
    const converted = await executeEntity(context(), {
      action: "list",
      entity: "product",
      filters: { ids: [product.id] },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    const weighted = entityFieldEnvelopeSchemas.product.list.parse(
      converted.items[0],
    );
    expect(fieldValueOf(weighted.fields.price)).toBe(13);
    expect(fieldValueOf(weighted.fields.unitPrice)?.perGram).toBeCloseTo(
      0.15,
      9,
    );
    expect(weighted.fields.unitPrice.result).toMatchObject({
      kind: "live",
      decision: { provenance: { kind: "computed" } },
    });
    const selected = await (
      await listOperations("product")
    ).listFields(
      context(),
      {
        filters: { ids: [product.id] },
        pagination: { pageIndex: 0, pageSize: 10 },
      },
      ["unitPrice"],
    );
    const selectedUnit = fieldEnvelopeFor(selected.items[0], "unitPrice");
    if (!selectedUnit)
      throw new Error("Selected unit-price envelope is missing");
    expect(
      z.object({ perGram: z.number() }).parse(fieldValueOf(selectedUnit))
        .perGram,
    ).toBeCloseTo(0.15, 9);
    expect(selected.items[0]).not.toHaveProperty("fields.price");
    expect(selected.items[0]).not.toHaveProperty("unitMappings");
    expect(selected.items[0]).not.toHaveProperty("food");
  });
});
