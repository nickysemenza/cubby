import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  expense,
  product,
  productCatalogLookup,
  productCoverLookup,
  purchase,
} from "~/server/db/schema";
import { effectiveExpenseSpendingCategorySql } from "~/server/domains/expense/repo/expense-category-resolution";

import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import { insertMemberGrant, resolveMemberBinding } from "../repo/grants";
import { captureForDatabase } from "./capture-routes";

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Sibling retailer captures and observed Products", () => {
  const ctx = withTestDb();

  async function setup(options: { grocery?: Record<string, unknown> } = {}) {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const other = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Other synthetic member",
    });
    const amazon = await insert(db, "vendor", {
      name: "Synthetic marketplace",
      website: "https://www.amazon.com",
    });
    const grocery = await insert(db, "vendor", {
      name: "Synthetic grocer",
      website: "www.wholefoodsmarket.com",
      ...options.grocery,
    });
    const amazonAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: amazon.id,
    });
    const groceryAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: grocery.id,
    });
    const member = { userId: actor.userId, ledgerPartyId: party.id };
    const binding = await resolveMemberBinding(db, member, "amazon", {
      id: amazonAccount.id,
    });
    if (!binding) throw new Error("Missing synthetic account");
    const token = mintCaptureToken();
    await insertMemberGrant(db, binding, await captureTokenHash(token));
    const endpoint = captureForDatabase(db);
    const submit = async (order: Record<string, unknown>) => {
      const orderId = String(order.orderId);
      const response = await endpoint.retailer.POST({
        params: {},
        request: new Request(
          "https://cubby.example.test/api/capture/retailer",
          {
            method: "POST",
            headers: {
              Authorization: "CubbyCapture " + token,
              origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              version: 1,
              client: "chrome_extension",
              order: {
                retailer: "amazon",
                pageUrl:
                  "https://www.amazon.com/your-orders/order-details?orderID=" +
                  orderId,
                orderedAt: "2026-02-10",
                currency: "USD",
                grandTotal: 10,
                lines: [
                  {
                    title: "Synthetic produce",
                    quantity: 1,
                    amount: 10,
                  },
                ],
                extractorVersion: "amazon-1",
                ...order,
              },
            }),
          },
        ),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    };
    const fopo = (orderId: string) =>
      "https://www.amazon.com/fopo/order-details?orderID=" + orderId;
    const purchasesOf = (orderId: string) =>
      repositoryQueries(db)
        .select({
          id: purchase.id,
          vendorId: purchase.vendorId,
          vendorAccountId: purchase.vendorAccountId,
        })
        .from(purchase)
        .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
    const linesOf = (purchaseId: PurchaseId) =>
      repositoryQueries(db)
        .select({
          id: expense.id,
          name: expense.name,
          lineKind: expense.lineKind,
          productId: expense.productId,
          productQuantity: expense.productQuantity,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
        .orderBy(expense.name);
    const productsWithAsin = (asin: string) =>
      repositoryQueries(db)
        .select({ productId: entityExternalId.entityId })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.kind, "asin"),
            eq(entityExternalId.externalId, asin),
            notDeleted(entityExternalId),
          ),
        );
    return {
      db,
      party,
      other,
      amazon,
      grocery,
      amazonAccount,
      groceryAccount,
      submit,
      fopo,
      purchasesOf,
      linesOf,
      productsWithAsin,
    };
  }

  it("moves an Amazon-booked order to Whole Foods Market when its receipt arrives", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000101";
    // The order first reached Cubby as Amazon mail, booked under Amazon.
    const booked = await insert(s.db, "purchase", {
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
      orderId,
      date: "2026-02-10",
    });
    const captured = await s.submit({ orderId, pageUrl: s.fopo(orderId) });
    expect(captured).toMatchObject({
      status: 200,
      body: { status: "ingested", match: "matched_purchase" },
    });
    expect(await s.purchasesOf(orderId)).toEqual([
      {
        id: booked.id,
        vendorId: s.grocery.id,
        vendorAccountId: s.groceryAccount.id,
      },
    ]);
    expect(await s.linesOf(booked.id)).toHaveLength(1);
  });

  it("keeps a Whole Foods Market order there when Amazon sees it later", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000102";
    expect((await s.submit({ orderId, pageUrl: s.fopo(orderId) })).status).toBe(
      200,
    );
    const [first] = await s.purchasesOf(orderId);
    expect(first).toMatchObject({
      vendorId: s.grocery.id,
      vendorAccountId: s.groceryAccount.id,
    });
    expect(
      (
        await s.submit({
          orderId,
          lines: [{ title: "Synthetic produce", quantity: 1, amount: 10 }],
          extractorVersion: "amazon-2",
        })
      ).status,
    ).toBe(200);
    expect(await s.purchasesOf(orderId)).toEqual([first]);
  });

  it("still refuses unrelated Vendors and other members", async () => {
    const s = await setup();
    const third = await insert(s.db, "vendor", {
      name: "Synthetic hardware",
      website: "https://hardware.example.test",
    });
    const thirdAccount = await insert(s.db, "vendorAccount", {
      ledgerPartyId: s.party.id,
      vendorId: third.id,
    });
    const unrelatedId = "111-0000000-0000103";
    await insert(s.db, "purchase", {
      vendorId: third.id,
      vendorAccountId: thirdAccount.id,
      orderId: unrelatedId,
      date: "2026-02-10",
    });
    const unrelated = await s.submit({ orderId: unrelatedId });
    expect(unrelated).toMatchObject({ status: 409 });

    const otherGrocery = await insert(s.db, "vendorAccount", {
      ledgerPartyId: s.other.id,
      vendorId: s.grocery.id,
    });
    const othersId = "111-0000000-0000104";
    await insert(s.db, "purchase", {
      vendorId: s.grocery.id,
      vendorAccountId: otherGrocery.id,
      orderId: othersId,
      date: "2026-02-10",
    });
    expect((await s.submit({ orderId: othersId })).status).toBe(409);
    expect(await s.purchasesOf(othersId)).toHaveLength(1);
  });

  it("creates one observed Product per identified receipt item and enriches it", async () => {
    const s = await setup();
    const kettle = {
      title: "Synthetic Kettle",
      quantity: 1,
      amount: 20,
      productUrl: "https://www.amazon.com/dp/B0SYNTH001",
      imageUrl: "https://m.media-amazon.com/images/I/synthetic-kettle.jpg",
    };
    const orderId = "111-0000000-0000105";
    expect(
      (
        await s.submit({
          orderId,
          grandTotal: 50,
          lines: [
            kettle,
            kettle,
            {
              title: "Synthetic eGift Card",
              quantity: 1,
              amount: 5,
              productUrl: "https://www.amazon.com/dp/B0SYNTH002",
            },
            { title: "Synthetic loose item", quantity: 1, amount: 3 },
          ],
          charges: [{ kind: "tip", label: "Tip", amount: 2 }],
        })
      ).status,
    ).toBe(200);
    const [booked] = await s.purchasesOf(orderId);
    const lines = await s.linesOf(booked!.id);
    const kettles = lines.filter((line) => line.name === "Synthetic Kettle");
    expect(kettles).toHaveLength(2);
    const productId = kettles[0]!.productId;
    expect(productId).not.toBeNull();
    expect(kettles.map((line) => line.productId)).toEqual([
      productId,
      productId,
    ]);
    expect(kettles[0]!.productQuantity).not.toBeNull();
    for (const line of lines.filter((row) => !kettles.includes(row)))
      expect(line.productId).toBeNull();
    expect(await s.productsWithAsin("B0SYNTH001")).toEqual([{ productId }]);
    expect(await s.productsWithAsin("B0SYNTH002")).toEqual([]);
    const q = repositoryQueries(s.db);
    expect(
      await q
        .select({ productId: productCatalogLookup.productId })
        .from(productCatalogLookup)
        .where(eq(productCatalogLookup.productId, productId!)),
    ).toHaveLength(1);
    expect(
      await q
        .select({ productId: productCoverLookup.productId })
        .from(productCoverLookup)
        .where(eq(productCoverLookup.productId, productId!)),
    ).toHaveLength(1);

    // A later order of the same item binds the same Product.
    const repeatId = "111-0000000-0000106";
    expect(
      (await s.submit({ orderId: repeatId, grandTotal: 20, lines: [kettle] }))
        .status,
    ).toBe(200);
    const [repeat] = await s.purchasesOf(repeatId);
    expect((await s.linesOf(repeat!.id)).map((line) => line.productId)).toEqual(
      [productId],
    );
    expect(await s.productsWithAsin("B0SYNTH001")).toHaveLength(1);
  });

  it("abstains, without failing settlement, when a Product already resembles the item", async () => {
    const s = await setup();
    await insert(s.db, "product", { name: "Synthetic Lamp" });
    const orderId = "111-0000000-0000107";
    expect(
      (
        await s.submit({
          orderId,
          lines: [
            {
              title: "Synthetic Lamp",
              quantity: 1,
              amount: 10,
              productUrl: "https://www.amazon.com/dp/B0SYNTH003",
            },
          ],
        })
      ).status,
    ).toBe(200);
    const [booked] = await s.purchasesOf(orderId);
    expect(await s.linesOf(booked!.id)).toHaveLength(1);
    expect(await s.productsWithAsin("B0SYNTH003")).toEqual([]);
    expect(
      await repositoryQueries(s.db)
        .select({ id: product.id })
        .from(product)
        .where(and(eq(product.name, "Synthetic Lamp"), notDeleted(product))),
    ).toHaveLength(1);
  });

  it("files an uncategorized observed grocery Product under the grocer's category", async () => {
    const { db } = ctx;
    const groceries = await insert(db, "spendingCategory", {
      name: "Synthetic groceries",
      productExpectation: "required",
    });
    const s = await setup({
      grocery: {
        spendingProfile: "food_retail",
        defaultSpendingCategoryId: groceries.id,
      },
    });
    const orderId = "111-0000000-0000108";
    expect(
      (
        await s.submit({
          orderId,
          pageUrl: s.fopo(orderId),
          grandTotal: 4,
          lines: [
            {
              title: "Synthetic Apples",
              quantity: 1.2,
              unit: "lb",
              amount: 4,
              productUrl: "https://www.amazon.com/dp/B0SYNTH004",
            },
          ],
        })
      ).status,
    ).toBe(200);
    const [booked] = await s.purchasesOf(orderId);
    const [line] = await s.linesOf(booked!.id);
    expect(line?.name).toBe("Synthetic Apples (1.2 lb)");
    expect(line?.productId).not.toBeNull();
    const [created] = await repositoryQueries(db)
      .select({ name: product.name, categoryId: product.categoryId })
      .from(product)
      .where(eq(product.id, line!.productId!));
    expect(created).toEqual({ name: "Synthetic Apples", categoryId: null });
    const result = await repositoryQueries(db).execute<{
      categoryId: string | null;
    }>(
      sql`SELECT ${effectiveExpenseSpendingCategorySql("e")} AS "categoryId" FROM "Expense" e WHERE e.id = ${line!.id}`,
    );
    expect(result.rows[0]?.categoryId).toBe(groceries.id);
    expect(
      await repositoryQueries(db)
        .select({ id: expense.id })
        .from(expense)
        .where(inArray(expense.purchaseId, [booked!.id])),
    ).toHaveLength(1);
  });
});
