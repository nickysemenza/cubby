import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordPrice } from "~/domains/price/server/repo/price";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { attachProductComponents } from "./product-components";
import { productPricesReport } from "./product-prices-report";

// Failure modes: the average disagrees with the page header; a folded shelf tag
// becomes unreachable; an ignored or inconvertible price reads as averaged.
describe("Product prices report", () => {
  const ctx = withTestDb();

  it("lists every price behind the header's Unit price and closes with its average", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic ground fennel",
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 2, unit: "oz" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    expect(await productPricesReport(ctx.db, product.entityId)).toMatchObject([
      { rows: [], empty: "None yet." },
    ]);

    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Bulk Bins",
    });
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-04-10",
    });
    const pack = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic jars",
        date: "2025-05-01",
        cost: 12,
        productId: product.id,
        productQuantity: 3,
      }),
    );
    const weighed = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic refill",
        date: "2026-04-10",
        cost: 6,
        purchaseId: purchase.output.id,
        productId: product.id,
        productQuantity: 0.125,
        productQuantityUnit: "lb",
      }),
    );
    const save = (input: {
      price: number;
      unit: string;
      seenOn: string;
      vendorId?: typeof seller.output.id;
      estimated?: boolean;
    }) =>
      recordPrice(
        ctx.db,
        {
          productId: product.id,
          vendorId: input.vendorId ?? null,
          price: input.price,
          amount: { value: 1, unit: input.unit },
          seenOn: input.seenOn,
          estimated: input.estimated ?? false,
          sourceUrl: null,
          note: null,
        },
        ctx.actor,
      );
    const shelfTag = await save({
      price: 48,
      unit: "lb",
      seenOn: "2026-04-10",
      vendorId: seller.output.id,
    });
    await save({ price: 3, unit: "bunch", seenOn: "2026-02-02" });
    await save({
      price: 9,
      unit: "each",
      seenOn: "2026-06-01",
      estimated: true,
    });
    const [peer, kit] = await Promise.all(
      ["Synthetic kit peer", "Synthetic spice kit"].map((name) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name }),
          ctx.actor,
        ),
      ),
    );
    if (!peer || !kit) throw new Error("Expected both kit products");
    await attachProductComponents(
      ctx.db,
      kit.entityId,
      [product, peer].map(({ entityId }) => ({
        productId: entityId,
        quantity: 1,
      })),
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic kit order",
        date: "2025-03-01",
        cost: 8, // Two equal parts, $4 each.
        productId: kit.id,
        productQuantity: 1,
      }),
    );
    await drainFixtureDerivedWrites(ctx.db);

    const [table] = await productPricesReport(ctx.db, product.entityId);
    if (table?.kind !== "table") throw new Error("Expected one table");
    expect(table.columns).toEqual([
      "Seller",
      "Date",
      "Type",
      "Price",
      "For",
      "Unit price",
    ]);
    expect(table.rows.map((row) => row.cells)).toEqual([
      [
        "No seller",
        "Jun 1, 2026",
        "Estimate",
        "$9.00",
        "1 each · 2 oz",
        "$4.50/oz · not averaged",
      ],
      [
        "Synthetic Bulk Bins",
        "Apr 10, 2026",
        "Paid, also seen",
        "$6.00",
        "⅛ lb",
        "$3/oz",
      ],
      [
        "No seller",
        "Feb 2, 2026",
        "Seen",
        "$3.00",
        "1 bunch",
        "$3/bunch · not averaged",
      ],
      [
        "No seller",
        "May 1, 2025",
        "Paid",
        "$12.00",
        "3 each · 2 oz each",
        "$2/oz",
      ],
      [
        "No seller",
        "Mar 1, 2025",
        "From a kit",
        "$4.00",
        "1 each · 2 oz",
        "$2/oz",
      ],
    ]);
    expect(table.rows.map((row) => row.ref?.entity)).toEqual([
      "price",
      "expense",
      "price",
      "expense",
      "expense",
    ]);
    // Each name opens what it names; the folded shelf tag stays reachable.
    expect(table.rows[1]).toMatchObject({
      ref: { id: weighed.output.id },
      presentation: {
        "0": {
          records: [
            {
              label: "Synthetic Bulk Bins",
              ref: { entity: "vendor", id: seller.output.id },
            },
          ],
        },
        "2": {
          records: [
            {
              label: "Paid",
              ref: { entity: "expense", id: weighed.output.id },
            },
            { label: "Seen", ref: { entity: "price", id: shelfTag.output.id } },
          ],
        },
      },
    });
    expect(table.rows[0]?.presentation?.["0"]).toEqual({
      kind: "records",
      records: [],
    });
    expect(table.rows.map((row) => row.compact)).toEqual([
      {
        value: "$4.50/oz",
        detail: [
          "Jun 1, 2026",
          "Estimate",
          "$9 for 1 each (2 oz)",
          "not averaged",
        ],
      },
      {
        value: "$3/oz",
        detail: ["Apr 10, 2026", "Paid, also seen", "$6 for ⅛ lb"],
      },
      {
        value: "$3/bunch",
        detail: ["Feb 2, 2026", "Seen", "$3 for 1 bunch", "not averaged"],
      },
      {
        value: "$2/oz",
        detail: ["May 1, 2025", "Paid", "$12 for 3 each (2 oz each)"],
      },
      {
        value: "$2/oz",
        detail: ["Mar 1, 2025", "From a kit", "$4 for 1 each (2 oz)"],
      },
    ]);
    expect(table.rows[3]?.ref?.id).toBe(pack.output.id);
    expect(table.footer).toEqual({ label: "Average of 3", value: "$2.33/oz" });

    const { item } = await executeEntity(
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      {
        action: "get",
        entity: "product",
        id: product.id,
        missing: "error",
      },
    );
    const header = fieldValueOf(
      entityFieldEnvelopeSchemas.product.detail.parse(item).fields
        .unitPriceDetailLabel,
    );
    expect(header?.split(" · ")[0]).toBe(table.footer?.value);
  });
});
