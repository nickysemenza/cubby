import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { recordPrice } from "~/domains/price/server/repo/price";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  loadAveragePrices,
  loadProductPriceFacts,
  loadProductPriceObservations,
  loadProductPricing,
} from "./pricing";
import { attachProductComponents } from "./product-components";
import { productPricesReport } from "./product-prices-report";

// Failure modes: the average disagrees with the page header; a folded shelf tag
// becomes unreachable; an ignored or inconvertible price reads as averaged.
describe("Product prices report", () => {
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
  /** The Unit price as the page header receives it. */
  const readHeader = async (id: string) => {
    const { item } = z.object({ item: z.unknown() }).parse(
      await kernel({
        action: "get",
        entity: "product",
        id,
        missing: "error",
      }),
    );
    return fieldValueOf(
      entityFieldEnvelopeSchemas.product.detail.parse(item).fields
        .unitPriceDetailLabel,
    );
  };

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
    const bunchTag = await save({
      price: 3,
      unit: "bunch",
      seenOn: "2026-02-02",
    });
    const estimateTag = await save({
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
    expect(table.rows.map((row) => row.date)).toEqual([
      { column: 1, day: "2026-06-01" },
      { column: 1, day: "2026-04-10" },
      { column: 1, day: "2026-02-02" },
      { column: 1, day: "2025-05-01" },
      { column: 1, day: "2025-03-01" },
    ]);
    expect(table.rows.map((row) => row.muted)).toEqual([
      true,
      undefined,
      true,
      undefined,
      undefined,
    ]);
    expect(table.rows.map((row) => row.savedPrices)).toEqual([
      [
        {
          id: estimateTag.output.id,
          label: "Estimate · $9 for 1 each",
          estimated: true,
        },
      ],
      [
        {
          id: shelfTag.output.id,
          label: "Seen · $48 for 1 lb",
          estimated: false,
        },
      ],
      [
        {
          id: bunchTag.output.id,
          label: "Seen · $3 for 1 bunch",
          estimated: false,
        },
      ],
      undefined,
      undefined,
    ]);
    expect(table.footer).toEqual({ label: "Average of 3", value: "$2.33/oz" });

    // A decoder written before `date`, `muted`, and `savedPrices` still reads the payload.
    const legacyTableSchema = z.object({
      kind: z.literal("table"),
      columns: z.array(z.string()),
      rows: z.array(
        z.object({
          id: z.string(),
          cells: z.array(z.string()),
          presentation: z.record(z.string(), z.unknown()).optional(),
          ref: z.object({ entity: z.string(), id: z.string() }).optional(),
          compact: z
            .object({ value: z.string(), detail: z.array(z.string()) })
            .optional(),
        }),
      ),
      footer: z.object({ label: z.string(), value: z.string() }).optional(),
      holdsRows: z.boolean().optional(),
      empty: z.string().optional(),
    });
    const decodedLegacy = legacyTableSchema.parse(table);
    expect(decodedLegacy.rows).toHaveLength(5);
    expect(decodedLegacy.footer).toEqual({
      label: "Average of 3",
      value: "$2.33/oz",
    });
    expect("date" in decodedLegacy.rows[0]!).toBe(false);
    expect("muted" in decodedLegacy.rows[0]!).toBe(false);
    expect("savedPrices" in decodedLegacy.rows[0]!).toBe(false);

    const header = await readHeader(product.id);
    expect(header?.split(" · ")[0]).toBe(table.footer?.value);
    expect(header).toMatch(/ · average of 3$/u);
  });

  it("counts only winning averaged groups in both header and footer and mutes excluded rows", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic whole peppercorns" }),
      ctx.actor,
    );
    const save = (input: {
      price: number;
      unit: string;
      seenOn: string;
      estimated?: boolean;
    }) =>
      recordPrice(
        ctx.db,
        {
          productId: product.id,
          vendorId: null,
          price: input.price,
          amount: { value: 1, unit: input.unit },
          seenOn: input.seenOn,
          estimated: input.estimated ?? false,
          sourceUrl: null,
          note: null,
        },
        ctx.actor,
      );
    // Two real lb prices ($32/lb and $48/lb -> $2.50/oz), one disconnected real
    // "bunch" price, and one lb estimate.
    await save({ price: 32, unit: "lb", seenOn: "2026-04-01" });
    await save({ price: 48, unit: "lb", seenOn: "2026-04-02" });
    await save({ price: 3, unit: "bunch", seenOn: "2026-04-03" });
    await save({
      price: 64,
      unit: "lb",
      seenOn: "2026-04-04",
      estimated: true,
    });
    await drainFixtureDerivedWrites(ctx.db);

    const [table] = await productPricesReport(ctx.db, product.entityId);
    if (table?.kind !== "table") throw new Error("Expected one table");
    expect(table.footer).toEqual({ label: "Average of 2", value: "$2.50/oz" });
    expect(await readHeader(product.id)).toBe(
      "$2.50/oz · $0.088/g · average of 2",
    );
    // Rows newest first: lb estimate (muted), bunch (muted), lb $48 (counted), lb $32 (counted).
    expect(table.rows.map((row) => row.muted)).toEqual([
      true,
      true,
      undefined,
      undefined,
    ]);
  });

  it("averages mixed connected units and estimate-only prices consistently between header and footer", async () => {
    const mixed = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic smoked paprika",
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
    await recordPrice(
      ctx.db,
      {
        productId: mixed.id,
        vendorId: null,
        price: 32,
        amount: { value: 1, unit: "lb" },
        seenOn: "2026-04-01",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: mixed.id,
        vendorId: null,
        price: 6,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-04-02",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const [mixedTable] = await productPricesReport(ctx.db, mixed.entityId);
    if (mixedTable?.kind !== "table") throw new Error("Expected one table");
    expect(mixedTable.footer).toEqual({
      label: "Average of 2",
      value: "$2.50/oz",
    });
    expect(mixedTable.rows.map((row) => row.muted)).toEqual([
      undefined,
      undefined,
    ]);
    expect(await readHeader(mixed.id)).toBe(
      "$2.50/oz · $0.088/g · average of 2",
    );

    // Estimate-only: both rows count, footer says Average of 2, header names estimated prices.
    const estimatedOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic rare vanilla" }),
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: estimatedOnly.id,
        vendorId: null,
        price: 32,
        amount: { value: 1, unit: "lb" },
        seenOn: "2026-05-01",
        estimated: true,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: estimatedOnly.id,
        vendorId: null,
        price: 64,
        amount: { value: 1, unit: "lb" },
        seenOn: "2026-05-02",
        estimated: true,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const [estTable] = await productPricesReport(
      ctx.db,
      estimatedOnly.entityId,
    );
    if (estTable?.kind !== "table") throw new Error("Expected one table");
    expect(estTable.footer).toEqual({ label: "Average of 2", value: "$3/oz" });
    expect(estTable.rows.map((row) => row.muted)).toEqual([
      undefined,
      undefined,
    ]);
    expect(await readHeader(estimatedOnly.id)).toBe(
      "$3/oz · $0.106/g · average of 2 estimated prices",
    );
  });

  it("includes every folded saved Price with distinct labels when multiple saved Prices collapse", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic folded saffron" }),
      ctx.actor,
    );
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Spice Co",
    });
    // Distinct stated price/amount + estimated state: labels already differ.
    const lbPrice = await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 40,
        amount: { value: 1, unit: "lb" },
        seenOn: "2026-04-10",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const ozEstimate = await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 2.5,
        amount: { value: 1, unit: "oz" },
        seenOn: "2026-04-10",
        estimated: true,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    // Identical type, price, and amount on another day: disambiguated by shortcode.
    const dupA = await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 32,
        amount: { value: 1, unit: "lb" },
        seenOn: "2026-03-01",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const dupB = await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: seller.output.id,
        price: 32,
        amount: { value: 1, unit: "lb" },
        seenOn: "2026-03-01",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );

    const [table] = await productPricesReport(ctx.db, product.entityId);
    if (table?.kind !== "table") throw new Error("Expected one table");
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]?.savedPrices).toEqual([
      { id: lbPrice.output.id, label: "Seen · $40 for 1 lb", estimated: false },
      {
        id: ozEstimate.output.id,
        label: "Estimate · $2.50 for 1 oz",
        estimated: true,
      },
    ]);
    const dupLabels = table.rows[1]?.savedPrices?.map((entry) => entry.label);
    expect(dupLabels).toHaveLength(2);
    expect(new Set(dupLabels).size).toBe(2);
    expect(table.rows[1]?.savedPrices?.map((entry) => entry.id).sort()).toEqual(
      [dupA.output.id, dupB.output.id].sort(),
    );
  });

  it("lists saved Prices for service Products with no unit price or average while keeping pricing reads empty", async () => {
    const serviceCategory = await createRepoEntity(ctx, "productCategory", {
      name: "Synthetic home services",
      feature: null,
      parentId: taxonomyShortcode("services"),
    });
    const serviceProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic chimney sweep",
        categoryId: serviceCategory.output.id,
      }),
      ctx.actor,
    );
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Hearth Co",
    });
    const quoted = await recordPrice(
      ctx.db,
      {
        productId: serviceProduct.id,
        vendorId: seller.output.id,
        price: 150,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-05-12",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const estimated = await recordPrice(
      ctx.db,
      {
        productId: serviceProduct.id,
        vendorId: null,
        price: 175,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-08-20",
        estimated: true,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic annual sweep",
        date: "2026-04-01",
        cost: 160,
        productId: serviceProduct.id,
        productQuantity: 1,
      }),
    );
    await drainFixtureDerivedWrites(ctx.db);

    const [table] = await productPricesReport(ctx.db, serviceProduct.entityId);
    if (table?.kind !== "table") throw new Error("Expected one table");
    expect(table.columns).toEqual(["Seller", "Date", "Type", "Price", "For"]);
    expect(table.footer).toBeUndefined();
    expect(table.rows.map((row) => row.cells)).toEqual([
      ["No seller", "Aug 20, 2026", "Estimate", "$175.00", "1 each"],
      ["Synthetic Hearth Co", "May 12, 2026", "Seen", "$150.00", "1 each"],
    ]);
    expect(table.rows.map((row) => row.muted)).toEqual([undefined, undefined]);
    expect(table.rows.map((row) => row.date)).toEqual([
      { column: 1, day: "2026-08-20" },
      { column: 1, day: "2026-05-12" },
    ]);
    expect(table.rows.map((row) => row.savedPrices)).toEqual([
      [
        {
          id: estimated.output.id,
          label: "Estimate · $175 for 1 each",
          estimated: true,
        },
      ],
      [
        {
          id: quoted.output.id,
          label: "Seen · $150 for 1 each",
          estimated: false,
        },
      ],
    ]);

    // Every non-report pricing read for services stays empty (no unit price figure).
    const serviceHeader = await readHeader(serviceProduct.id);
    expect(serviceHeader).toMatch(/^Not applicable/u);
    expect(serviceHeader).not.toContain("$");
    expect(
      (
        await loadProductPriceObservations(ctx.db, [serviceProduct.entityId])
      ).get(serviceProduct.entityId),
    ).toEqual([]);
    expect(
      (await loadAveragePrices(ctx.db, [serviceProduct.entityId])).get(
        serviceProduct.entityId,
      ),
    ).toEqual([]);
    expect(
      (
        await loadProductPriceFacts(ctx.db, [{ id: serviceProduct.entityId }])
      ).get(serviceProduct.entityId),
    ).toMatchObject({
      value: null,
      evidence: {
        service: true,
        recordedPrice: null,
        measuredPrices: [],
        averagePrices: [],
      },
    });
    expect(
      (await loadProductPricing(ctx.db, [{ id: serviceProduct.entityId }])).get(
        serviceProduct.entityId,
      ),
    ).toMatchObject({
      effectivePrice: null,
      derivedPrice: null,
      recordedPrice: null,
      measuredPrices: [],
      averagePrices: [],
    });
  });

  it("matches the header after each write, before background work runs", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic ground sumac" }),
      ctx.actor,
    );
    const save = async (price: number, seenOn: string) =>
      z.object({ item: z.object({ id: z.string() }) }).parse(
        await kernel({
          action: "create",
          entity: "price",
          data: {
            productId: product.id,
            vendorId: null,
            price,
            amount: { value: 1, unit: "oz" },
            seenOn,
            estimated: false,
            sourceUrl: null,
          },
        }),
      ).item.id;
    const expectUnitPrice = async (value: string, count: number) => {
      const [table] = await productPricesReport(ctx.db, product.entityId);
      if (table?.kind !== "table") throw new Error("Expected one table");
      const header = await readHeader(product.id);
      const expectedFooter =
        count > 1 ? { label: `Average of ${count}`, value } : undefined;
      const expectedSuffix = count > 1 ? ` · average of ${count}` : "";
      expect(table.footer).toEqual(expectedFooter);
      expect(header?.split(" · ")[0]).toBe(value);
      expect(header?.endsWith(expectedSuffix)).toBe(true);
      expect(header?.includes("average of") ?? false).toBe(count > 1);
    };
    await save(1, "2026-01-01");
    const edited = await save(3, "2026-02-01");
    await drainFixtureDerivedWrites(ctx.db);
    await expectUnitPrice("$2/oz", 2);

    await kernel({
      action: "update",
      entity: "price",
      id: edited,
      data: { price: 5 },
    });
    await expectUnitPrice("$3/oz", 2);

    const added = await save(9, "2026-03-01");
    await expectUnitPrice("$5/oz", 3);

    // Toggle to estimate before background work runs -> drops from 3 to 2 in both header and footer.
    await kernel({
      action: "update",
      entity: "price",
      id: added,
      data: { estimated: true },
    });
    await expectUnitPrice("$3/oz", 2);

    // Toggle back to real -> returns to 3 in both header and footer.
    await kernel({
      action: "update",
      entity: "price",
      id: added,
      data: { estimated: false },
    });
    await expectUnitPrice("$5/oz", 3);

    await kernel({ action: "delete", entity: "price", ids: [added] });
    await expectUnitPrice("$3/oz", 2);

    // Delete down to 1 -> neither header nor footer shows an average count.
    await kernel({ action: "delete", entity: "price", ids: [edited] });
    await expectUnitPrice("$1/oz", 1);

    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic sumac refill",
        date: "2026-04-10",
        cost: 24,
        productId: product.id,
        productQuantity: 2,
        productQuantityUnit: "oz",
      }),
    );
    await expectUnitPrice("$6.50/oz", 2);
  });

  it("clears the header with the last price it can convert", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic dried mint" }),
      ctx.actor,
    );
    const save = async (price: number, unit: string) =>
      z.object({ item: z.object({ id: z.string() }) }).parse(
        await kernel({
          action: "create",
          entity: "price",
          data: {
            productId: product.id,
            vendorId: null,
            price,
            amount: { value: 1, unit },
            seenOn: "2026-01-01",
            estimated: false,
            sourceUrl: null,
          },
        }),
      ).item.id;
    const each = await save(4, "each");
    const ounce = await save(2, "oz");
    await drainFixtureDerivedWrites(ctx.db);
    expect(await readHeader(product.id)).toContain("$2/oz");

    await kernel({ action: "delete", entity: "price", ids: [ounce] });
    expect(await readHeader(product.id)).toContain("$4/ea");
    await kernel({ action: "delete", entity: "price", ids: [each] });
    expect(await readHeader(product.id)).toBeNull();
    await save(3, "bunch");
    expect(await readHeader(product.id)).toBeNull();
  });
});
