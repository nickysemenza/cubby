import { parseShortcodeFor, type RunId } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq } from "drizzle-orm";
import { createEntity } from "tooling/factories/create";
import { createRepoEntity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it, vi } from "vite-plus/test";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { deleteProducts } from "~/domains/product/server/repo/crud";
import * as orderImport from "~/domains/purchase-import/server/operations/import-orders";
import {
  memberImportWorld,
  memberImport,
  retainedMailFixture,
  mailSource,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { readMailCoverage } from "~/domains/purchase-import/server/repo/gmail/mail-coverage";
import { connectedOrderPurchaserProof } from "~/domains/purchase-import/server/repo/purchaser-evidence";
import { propagateShipmentPurchaseToShopOrders } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { retainOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import * as purchaseRepo from "~/domains/purchase/server/repo/purchase";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import { importReviewGap } from "~/domains/run/server/repo/import-review-read";
import { resolveOrderShipmentTargets } from "~/domains/shipment/server/repo/delivery-state";
import { associateShipment } from "~/domains/shipment/server/repo/evidence";
import { startShopSync } from "~/domains/shop/server/operations/sync";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { decideStatement } from "~/domains/transaction-import/server/repo/statement-decisions";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  email as emailTable,
  emailPurchaseLink,
  product,
  purchase,
  expense,
  financialTransactionAllocation,
  needsYouQuestion,
  run,
  runOperation,
  shopOrder,
  shipment,
  shipmentItem,
  shipmentObservation,
  sourceOrderObservation,
  sourceTransactionRecord,
  entityExternalId,
  vendorAccount,
  purchasePaymentEvidence,
  vendor,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { mapShopOrder } from "../policy/order";
import { shopOrderFixture } from "../policy/order.fixtures";
import {
  findPurchaseForShopOrderViaEmails,
  loadEmailsByPurchaseIds,
} from "../repo/shop-order-emails";
import { readShopOrderRawPayload } from "../repo/shop-order-read";
import {
  attemptShopOrder,
  intakeShopOrder,
  reintakeUnlinkedShopifyOrders,
  retainUnresolvedShopOrder,
} from "./order-intake";
import {
  relinkUnlinkedShopOrder,
  relinkUnlinkedShopOrdersPage,
} from "./order-relink";

const ctx = withTestDb();
const shopParcelScan = {
  tracking_number: "1Z999AA10123456784",
  carrier: "UPS",
  status: "shipped",
  occurred_at: "2026-09-02T18:00:00Z",
};

async function shopBookingFindings(runId: RunId) {
  return getDb(ctx.db)
    .select({ kind: importReviewGap.kind, summary: importReviewGap.summary })
    .from(importReviewGap)
    .where(eq(importReviewGap.runId, runId));
}

it("relinks only the requested Shop order when its resolved Purchase agrees", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const q = getDb(ctx.db);
  const storeUnpricedOrder = async (
    id: string,
    orderNumber: string,
    shopifyOrderId: string | null,
  ) => {
    const mapped = await mapShopOrder({
      ...shopOrderFixture(),
      id,
      shopify_order_id: shopifyOrderId,
      order_number: orderNumber,
      line_items: [],
      totals: [],
      permalink_url: `https://shop.example/orders/token-${id}`,
    });
    await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      mapped,
      seller.id,
    );
    const [row] = await q
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.shopOrderId, id));
    return row!;
  };
  const order = await storeUnpricedOrder("50101", "SYN-50101", "60101");
  const sibling = await storeUnpricedOrder("50102", "SYN-50102", null);
  const bookReceipt = (orderId: string) =>
    insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      purchaserOverrideId: party.id,
      orderId,
      date: "2026-09-01",
    });
  const receipt = await bookReceipt("SYN-50101");
  const otherReceipt = await bookReceipt("SYN-50102");
  const readLink = async (id: typeof order.id) => {
    const [row] = await q.select().from(shopOrder).where(eq(shopOrder.id, id));
    return row!.linkedPurchaseId;
  };

  expect(
    await relinkUnlinkedShopOrder(ctx.db, order.id, otherReceipt.id),
  ).toBeNull();
  expect(await readLink(order.id)).toBeNull();
  expect(await readLink(sibling.id)).toBeNull();
  expect(await relinkUnlinkedShopOrder(ctx.db, order.id, receipt.id)).toBe(
    receipt.id,
  );
  expect(await readLink(order.id)).toBe(receipt.id);
  expect(await readLink(sibling.id)).toBeNull();
  expect(
    await relinkUnlinkedShopOrder(ctx.db, order.id, otherReceipt.id),
  ).toBeNull();
  expect(await readLink(order.id)).toBe(receipt.id);
  expect(await q.select().from(purchase)).toHaveLength(2);
  expect(await q.select().from(expense)).toHaveLength(0);

  await relinkUnlinkedShopOrdersPage(ctx.db, null);
  expect(await readLink(sibling.id)).toBe(otherReceipt.id);
  const aliases = await q
    .select({
      purchaseId: entityExternalId.entityId,
      kind: entityExternalId.kind,
      value: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityKind, "purchase"),
        eq(entityExternalId.source, "shopify"),
        notDeleted(entityExternalId),
      ),
    );
  expect(aliases).toHaveLength(3);
  expect(aliases).toEqual(
    expect.arrayContaining([
      { purchaseId: receipt.id, kind: "platform_order_id", value: "60101" },
      {
        purchaseId: receipt.id,
        kind: "order_status_token",
        value: "token-50101",
      },
      {
        purchaseId: otherReceipt.id,
        kind: "order_status_token",
        value: "token-50102",
      },
    ]),
  );
});

it("retries a stored Shopify order once its seller can be distinguished from an unused brand", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor, {
    vendor: { name: "Example parent company" },
  });
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const q = getDb(ctx.db);
  const raw = shopOrderFixture();
  await insertWithShortcode(ctx.db, "vendor", {
    name: "Example brand",
    website: `https://${raw.seller.domain}/collections/example-brand`,
  });

  await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder(raw),
  );
  const [unlinked] = await q.select().from(shopOrder);
  expect(unlinked).toMatchObject({
    vendorId: null,
    linkedPurchaseId: null,
    financialChecksum: null,
  });
  expect(
    await reintakeUnlinkedShopifyOrders(ctx.db, ctx.actor, party.id, run),
  ).toEqual([]);
  expect(await q.select().from(shopOrder)).toEqual([unlinked]);

  await q
    .update(vendor)
    .set({ name: raw.seller.name })
    .where(eq(vendor.id, seller.id));
  expect(
    await reintakeUnlinkedShopifyOrders(
      ctx.db,
      ctx.actor,
      party.id,
      run,
      new Set([raw.id]),
    ),
  ).toEqual([]);
  expect(await q.select().from(shopOrder)).toEqual([unlinked]);

  const [task] = await reintakeUnlinkedShopifyOrders(
    ctx.db,
    ctx.actor,
    party.id,
    run,
  );
  const [booked] = await q.select().from(purchase);
  expect(booked).toMatchObject({ vendorId: seller.id });
  // Cubby's own sync booked it, so its Run is named.
  expect(
    await q
      .select({ runId: auditLog.runId })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, booked!.id), eq(auditLog.action, "create")),
      ),
  ).toEqual([{ runId: run }]);
  expect(task).toMatchObject({
    purchaseId: booked!.id,
    lines: expect.arrayContaining([
      expect.objectContaining({
        imageUrl: "https://cdn.shopify.com/synthetic.png",
      }),
    ]),
  });
  expect(await q.select().from(shopOrder)).toMatchObject([
    { vendorId: seller.id, linkedPurchaseId: booked!.id },
  ]);
});

it.each([1000, 1500])(
  "books a signed adjustment and leaves accepted money untouched on delivery refresh, total %i",
  async (total) => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
    const raw = shopOrderFixture(total);
    const mapped = await mapShopOrder(raw);
    await intakeShopOrder(ctx.db, ctx.actor, party.id, run, mapped);
    const q = getDb(ctx.db);
    const purchases = await q.select().from(purchase);
    const expenses = await q.select().from(expense);
    expect(purchases).toMatchObject([
      { statedTotal: BigInt(total), vendorAccountId: expect.any(String) },
    ]);
    expect(await q.select().from(vendorAccount)).toMatchObject([
      { ledgerPartyId: party.id },
    ]);
    expect(
      expenses
        .map((x) => [x.lineKind, x.cost] as const)
        .sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([
      ["other_adjustment", BigInt(total - 1200)],
      ["principal", 1200n],
    ]);
    await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      run,
      await mapShopOrder({ ...raw, delivery_status: "delivered" }),
    );
    const shopOrders = await q.select().from(shopOrder);
    expect(shopOrders).toMatchObject([
      {
        financialChecksum: mapped.row.financialChecksum,
        deliveryStatus: "delivered",
        linkedPurchaseId: purchases[0]!.id,
      },
    ]);
    expect(await q.select().from(purchase)).toEqual(purchases);
    expect(await q.select().from(expense)).toEqual(expenses);
    const materialized = shopOrders[0]!;
    expect(
      await connectedOrderPurchaserProof(ctx.db, {
        member: party.id,
        vendorId: purchases[0]!.vendorId,
        externalKey: raw.id,
        checksum: materialized.financialChecksum!,
      }),
    ).toEqual({ basis: "authenticated_aggregator_account", partyId: party.id });
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    expect(
      await executeEntity(context, {
        action: "get",
        entity: "shopOrder",
        id: materialized.shortcode,
        missing: "error",
      }),
    ).toMatchObject({
      item: { total: total / 100, unitemizedDelta: (total - 1200) / 100 },
    });
    const observations = await q.select().from(sourceOrderObservation);
    expect(observations).toHaveLength(1);
    const aliases = await q.select().from(entityExternalId);
    expect(aliases.map((x) => x.kind)).toEqual(
      expect.arrayContaining([
        "platform_order_id",
        "order_status_token",
        "shopify_shop_id",
        "shopify_domain",
        "item_number",
      ]),
    );
    expect(
      JSON.stringify([materialized, observations, aliases], (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    ).not.toMatch(/synthetic-secret|[?&]key=/u);
  },
);
it.each([true, false])(
  "converges the itemized Email and Shop observations in either order (Email first %s)",
  async (emailFirst) => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
    const mapped = await mapShopOrder(shopOrderFixture());
    const email = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "synthetic-details",
      checksum: "d".repeat(64),
    });
    const detailed = () =>
      memberImport(ctx.db, ctx.actor, {
        key: "synthetic-email",
        orders: [
          {
            stableOrderId: "email",
            vendorId: vendor.shortcode,
            source: mailSource(email),
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYNTHETIC-42",
                orderAliases: [
                  {
                    source: "shopify",
                    kind: "order_status_token",
                    value: "example-token",
                  },
                ],
                merchant: vendor.name,
                currency: "USD",
                orderedAt: "2026-09-01",
                printedGrandTotal: 15,
                lines: [
                  {
                    lineKind: "principal",
                    title: "Synthetic notebook",
                    amount: 12,
                    quantity: 2,
                  },
                  { lineKind: "tax", title: "Tax", amount: 2 },
                  { lineKind: "shipping", title: "Shipping", amount: 2 },
                  { lineKind: "discount", title: "Discount", amount: -1 },
                ],
                payments: [
                  { tender: "card", amount: 10 },
                  { tender: "stored_value", amount: 5 },
                ],
              },
            },
          },
        ],
      });
    if (emailFirst) await detailed();
    await intakeShopOrder(ctx.db, ctx.actor, party.id, run, mapped);
    if (!emailFirst) await detailed();
    const q = getDb(ctx.db);
    const purchases = await q
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    expect(purchases).toMatchObject([
      { orderId: "SYNTHETIC-42", statedTotal: 1500n },
    ]);
    expect(
      (await q.select().from(expense).where(notDeleted(expense)))
        .map((row) => row.lineKind)
        .sort(),
    ).toEqual(["discount", "principal", "shipping", "tax"]);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(2);
    const legs = await q.select().from(purchasePaymentEvidence);
    expect(legs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amountMinor: 1000n, tender: "card" }),
        expect.objectContaining({ amountMinor: 500n, tender: "stored_value" }),
      ]),
    );
    const [order] = purchases;
    if (!order) throw new Error("Missing converged purchase");
    await q
      .update(emailPurchaseLink)
      .set({ sourceOrderId: null })
      .where(eq(emailPurchaseLink.purchaseId, order.id));
    expect(
      (await loadEmailsByPurchaseIds(ctx.db, [order.id])).get(order.id),
    ).toHaveLength(1);
  },
);
it("ignores a projected acceptance without a bound receipt in Shop and Purchase reads", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const mapped = await mapShopOrder(shopOrderFixture());
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, mapped);
  const q = getDb(ctx.db);
  const [order] = await q.select().from(purchase);
  if (!order) throw new Error("Missing order");
  const placedAt = new Date("2026-09-20T18:00:00Z");
  await retainedMailFixture(ctx.db, {
    ledgerPartyId: party.id,
    messageId: "detached",
    sender: "orders@synthetic.example",
    checksum: "e".repeat(64),
    receivedAt: placedAt,
  });
  const [receipt] = await q
    .select()
    .from(emailTable)
    .where(eq(emailTable.messageId, "detached"));
  if (!receipt) throw new Error("Missing receipt");
  await q.insert(emailPurchaseLink).values({
    emailId: receipt.id,
    purchaseId: order.id,
    kind: "accepted",
    source: "import",
  });
  const match = await findPurchaseForShopOrderViaEmails(ctx.db, {
    ledgerPartyId: party.id,
    vendorId: order.vendorId,
    source: "email",
    displayName: "Synthetic order",
    sellerName: "Synthetic",
    sellerDomain: "synthetic.example",
    placedAt,
    rawPayload: {},
  });
  expect.soft(match).toBeNull();
  expect(
    (await loadEmailsByPurchaseIds(ctx.db, [order.id])).get(order.id) ?? [],
  ).toEqual([]);
});

it("materializes email leads and requires more than a nearby purchase from the same seller", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture(),
    q = getDb(ctx.db);
  const lead = await mapShopOrder({
    ...raw,
    id: "synthetic-lead",
    source: "email",
    shopify_order_id: null,
    totals: [],
    permalink_url: null,
  });
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, lead);
  expect(await q.select().from(shopOrder)).toMatchObject([
    { linkedPurchaseId: null },
  ]);
  const context = entityKernelContextSchema.parse(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
  const list = await executeEntity(context, {
    action: "list",
    entity: "shopOrder",
    filters: { source: ["email"] },
  });
  if (list.action !== "list" || !list.items[0])
    throw new Error("Shop lead is missing");
  expect(
    await executeEntity(context, {
      action: "get",
      entity: "shopOrder",
      id: list.items[0].id,
      missing: "error",
    }),
  ).toMatchObject({
    item: { displayName: raw.seller.name, linkedPurchaseId: null },
  });
  const coverage = () =>
    readMailCoverage(ctx.db, ctx.actor.userId, resolveVendorNames);
  expect((await coverage()).orderCoverageLeads).toEqual([
    {
      shopOrderId: list.items[0].id,
      memberId: party.shortcode,
      vendorName: raw.seller.name,
      vendorDomain: raw.seller.domain,
      placedDate: "2026-09-01",
      sourceKind: "shop_order",
      vendorId: expect.stringMatching(/^VEN-/u),
      orderRef: "synthetic-lead",
    },
  ]);
  expect(await q.select().from(purchase)).toHaveLength(0);
  expect(await q.select().from(expense)).toHaveLength(0);
  await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder(raw),
  );
  const purchases = await q.select().from(purchase),
    expenses = await q.select().from(expense);
  const storedLead = () =>
    q.select().from(shopOrder).where(eq(shopOrder.source, "email"));
  await relinkUnlinkedShopOrdersPage(ctx.db, null);
  expect(await storedLead()).toMatchObject([{ linkedPurchaseId: null }]);
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, lead);
  expect(await storedLead()).toMatchObject([{ linkedPurchaseId: null }]);
  expect((await coverage()).orderCoverageLeads).toHaveLength(1);

  // A later refresh supplies the missing total. The unique owner, seller,
  // amount and date now agree without a second booking.
  const pricedLead = await mapShopOrder({
    ...raw,
    id: "synthetic-lead",
    source: "email",
    shopify_order_id: null,
    permalink_url: null,
  });
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, pricedLead);
  expect(await storedLead()).toMatchObject([
    { linkedPurchaseId: purchases[0]!.id },
  ]);
  // A partial refresh must preserve the established association.
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, lead);
  expect(await storedLead()).toMatchObject([
    { linkedPurchaseId: purchases[0]!.id },
  ]);

  // The connected order's status token remains sufficient on its own.
  const tokenLead = await mapShopOrder({
    ...raw,
    id: "synthetic-token-lead",
    source: "email",
    shopify_order_id: null,
    totals: [],
    placed_at: null,
  });
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, tokenLead);
  expect(await storedLead()).toMatchObject([
    { linkedPurchaseId: purchases[0]!.id },
    { linkedPurchaseId: purchases[0]!.id },
  ]);
  expect((await coverage()).orderCoverageLeads).toEqual([]);
  expect(await q.select().from(purchase)).toEqual(purchases);
  expect(await q.select().from(expense)).toEqual(expenses);
});

it("looks up a Product's recorded Shopify variant through the public enrichment action", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture();
  await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    runId,
    await mapShopOrder(raw),
  );
  const q = getDb(ctx.db);
  const [item] = await q
    .select({ code: product.shortcode })
    .from(product)
    .innerJoin(entityExternalId, eq(entityExternalId.entityId, product.id))
    .where(eq(entityExternalId.kind, "item_number"));
  const variantId = raw.line_items[0]!.item.id;
  const lookups: { name: string; ids: string[] }[] = [];
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe("https://mcp.shop.com/");
      expect(request.headers.has("Authorization")).toBe(false);
      const rpc = await request.json();
      let result: object;
      if (rpc.method === "server/discover")
        result = {
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "synthetic-shop",
              version: "1",
            },
          },
        };
      else if (rpc.method === "tools/list") result = { tools: [] };
      else {
        lookups.push({
          name: rpc.params.name,
          ids: rpc.params.arguments.catalog.ids,
        });
        result = {
          content: [],
          structuredContent: {
            products: [
              {
                title: "Synthetic notebook",
                variants: [
                  {
                    id: variantId,
                    title: "Blue",
                    sku: "SYN-B",
                    barcodes: [{ type: "GTIN", value: "00012345678905" }],
                    price: { amount: 600, currency: "USD" },
                    seller: { name: "Synthetic seller" },
                    url: "https://shop.example/products/book?key=synthetic-secret",
                    media: [
                      {
                        type: "image",
                        url: "https://shop.example/blue.png?key=synthetic-secret",
                      },
                    ],
                    inputs: [{ id: variantId, match: "exact" }],
                  },
                ],
              },
            ],
          },
        };
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { resultType: "complete", ...result },
      });
    });
  try {
    for (const input of [{ productId: item!.code }, { variantId }]) {
      const reply = await callMcpTool(
        createMcpServer(),
        "product_enrichment_read",
        { action: "lookup_shopify_variant", input },
        { db: ctx.db, actorContext: ctx.actor },
      );
      expect(reply.structuredContent).toEqual({
        variants: [
          {
            variantId,
            title: "Synthetic notebook",
            variantTitle: "Blue",
            sku: "SYN-B",
            gtin: "00012345678905",
            price: 600,
            currency: "USD",
            vendor: "Synthetic seller",
            productUrl: "https://shop.example/products/book",
            imageUrls: ["https://shop.example/blue.png"],
            inputs: [{ id: variantId, match: "exact" }],
          },
        ],
      });
    }
    expect(lookups).toEqual([
      { name: "lookup_catalog", ids: [variantId] },
      { name: "lookup_catalog", ids: [variantId] },
    ]);
    upstream.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "17" } }),
    );
    const limited = await callMcpTool(
      createMcpServer(),
      "product_enrichment_read",
      { action: "lookup_shopify_variant", input: { variantId } },
      { db: ctx.db, actorContext: ctx.actor },
    );
    expect(limited.isError).toBe(true);
    expect(JSON.stringify(limited.content)).toMatch(/shop_rate_limited.*17000/);
  } finally {
    upstream.mockRestore();
  }
});

it("holds a conflicting Shop receipt without creating a duplicate of the bank-lump Purchase", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const account = (
    await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Shop Card",
      ledgerPartyId: party.shortcode,
    })
  ).output;
  await createEntity(
    buildKernelContext(ctx.db, ctx.actor.userId),
    "spendingCategory",
    {
      name: "Shopping",
    },
  );
  await recordSourceTransactionRecords(
    ctx.db,
    recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        label: "shop-lump-fixture.csv",
        fingerprint: "shop-lump-fixture",
        dateKind: "transaction",
        rowCountDeclared: null,
        notes: null,
      },
      rows: [
        {
          accountDescriptor: "Synthetic Shop Card",
          statementDate: "2026-09-01",
          providerAmount: -15,
          merchant: "Synthetic service merchant",
          rawDescription: "SYNTHETIC SERVICE MERCHANT",
          sourceCategory: "Shopping",
          providerTransactionId: "shop-lump-tx-1",
          providerAccountId: "synthetic-shop-card",
          providerData: {
            id: "shop-lump-tx-1",
            account_id: "synthetic-shop-card",
          },
          providerStatus: "posted",
          providerNotes: null,
          rowPosition: 1,
        },
      ],
    }),
    ctx.actor,
  );
  const q = getDb(ctx.db);
  const [observation] = await q.select().from(sourceTransactionRecord);
  const booked = await decideStatement(
    ctx.db,
    ctx.actor,
    statementDecisionInput.parse({
      observationId: observation!.shortcode,
      accountId: account.id,
      application: { action: "book", kindOverride: "purchase" },
    }),
  );
  expect(booked.status).toBe("applied");
  const [lumpPurchase] = await q
    .select()
    .from(purchase)
    .where(notDeleted(purchase));
  expect(lumpPurchase).toBeTruthy();
  const readLedger = () =>
    q
      .select({
        id: expense.id,
        cost: expense.cost,
        productId: expense.productId,
        deletedAt: expense.deletedAt,
      })
      .from(expense)
      .where(eq(expense.purchaseId, lumpPurchase!.id))
      .orderBy(expense.id);
  const readAllocations = () =>
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          notDeleted(financialTransactionAllocation),
          eq(financialTransactionAllocation.purchaseId, lumpPurchase!.id),
        ),
      );
  const ledgerBefore = await readLedger();
  const allocationsBefore = await readAllocations();
  expect(allocationsBefore).toHaveLength(1);

  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture(1500);
  const mapped = await mapShopOrder(raw);
  const outcome = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    runId,
    mapped,
  );

  expect(outcome.purchaseId).toBeNull();
  expect(await shopBookingFindings(runId)).toContainEqual(
    expect.objectContaining({ kind: "source_financial_changed" }),
  );
  expect(await q.select().from(shopOrder)).toMatchObject([
    { linkedPurchaseId: null, financialChecksum: null },
  ]);
  const livePurchases = await q
    .select()
    .from(purchase)
    .where(notDeleted(purchase));
  expect(livePurchases).toHaveLength(1);
  const observations = await q
    .select()
    .from(sourceOrderObservation)
    .where(notDeleted(sourceOrderObservation));
  expect(observations).toHaveLength(1);
  expect(await readLedger()).toEqual(ledgerBefore);
  expect(await readAllocations()).toEqual(allocationsBefore);

  // Model an older Shop row whose checksum was stamped before its Purchase
  // link converged. The pending review for this source still holds the money.
  await q.update(shopOrder).set({
    linkedPurchaseId: lumpPurchase!.id,
    financialChecksum: mapped.row.financialChecksum,
  });
  const replay = await mapShopOrder({
    ...raw,
    permalink_url: "https://shop.example/orders/synthetic-pending-review",
  });
  expect(replay.row.financialChecksum).toBe(mapped.row.financialChecksum);
  await q.update(run).set({ status: "completed" }).where(eq(run.id, runId));
  const replayRun = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "incremental",
  );
  expect(
    await intakeShopOrder(ctx.db, ctx.actor, party.id, replayRun, replay),
  ).toMatchObject({ purchaseId: null });
  expect(await q.select().from(shopOrder)).toMatchObject([
    { linkedPurchaseId: lumpPurchase!.id, financialChecksum: null },
  ]);
  expect(
    await q
      .select()
      .from(entityExternalId)
      .where(eq(entityExternalId.externalId, "synthetic-pending-review")),
  ).toEqual([]);
  expect(await readLedger()).toEqual(ledgerBefore);
  expect(await readAllocations()).toEqual(allocationsBefore);
});

it("heals an unlinked Shopify variant and retains a late alias on unchanged replay", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  // Seed an exact-name product so the first sync holds the line unresolved.
  const blocker = await createEntity(
    buildKernelContext(ctx.db, ctx.actor.userId),
    "product",
    { name: "Synthetic notebook" },
  );
  const run1 = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture(1500);
  const mapped = await mapShopOrder(raw);
  const first = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run1,
    mapped,
  );
  const q = getDb(ctx.db);
  const [unlinkedBefore] = await q
    .select({ productId: expense.productId })
    .from(expense)
    .where(
      and(
        notDeleted(expense),
        eq(expense.purchaseId, first.purchaseId!),
        eq(expense.lineKind, "principal"),
      ),
    );
  expect(unlinkedBefore?.productId).toBeNull();

  // Remove the ambiguity and replay with a new status token and the same financial checksum.
  const [blockerRow] = await q
    .select({ id: product.id })
    .from(product)
    .where(eq(product.shortcode, blocker.id));
  await deleteProducts(ctx.db, [blockerRow!.id], ctx.actor);
  const replay = await mapShopOrder({
    ...raw,
    permalink_url: "https://shop.example/orders/late-status-token",
  });
  expect(replay.row.financialChecksum).toBe(mapped.row.financialChecksum);
  const run2 = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  // Booking provenance outlives the Run's operation receipt.
  await q.delete(runOperation).where(eq(runOperation.runId, run1));
  const book = vi.spyOn(orderImport, "bookConnectedOrder");
  try {
    const second = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      run2,
      replay,
    );
    expect(second.purchaseId).toBe(first.purchaseId);
    expect(book).not.toHaveBeenCalled();
  } finally {
    book.mockRestore();
  }
  expect(
    await q
      .select({ entityId: entityExternalId.entityId })
      .from(entityExternalId)
      .where(
        and(
          notDeleted(entityExternalId),
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.source, "shopify"),
          eq(entityExternalId.kind, "order_status_token"),
          eq(entityExternalId.externalId, "late-status-token"),
        ),
      ),
  ).toEqual([{ entityId: first.purchaseId }]);
  const healedLines = await q
    .select()
    .from(expense)
    .where(
      and(
        notDeleted(expense),
        eq(expense.purchaseId, first.purchaseId!),
        eq(expense.lineKind, "principal"),
      ),
    );
  expect(healedLines).toHaveLength(1);
  expect(healedLines[0]?.productId).toBeTruthy();
  expect(healedLines[0]?.productQuantity).toBe(
    raw.line_items[0]!.quantity.total,
  );
  expect(healedLines[0]?.cost).toBe(1200n);
});

it("revalidates a legacy booking once after its Run operation receipt expires", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const initialRun = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "incremental",
  );
  const mapped = await mapShopOrder(shopOrderFixture());
  const booked = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    initialRun,
    mapped,
  );
  expect(booked.purchaseId).toBeTruthy();
  const q = getDb(ctx.db);
  const [source] = await q.select().from(shopOrder);
  await q.delete(auditLog).where(eq(auditLog.entityId, source!.id));
  await q.delete(runOperation).where(eq(runOperation.runId, initialRun));
  await q
    .update(run)
    .set({ status: "completed" })
    .where(eq(run.id, initialRun));

  const replayRun = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "incremental",
  );
  const replay = () =>
    intakeShopOrder(ctx.db, ctx.actor, party.id, replayRun, mapped);
  const book = vi.spyOn(orderImport, "bookConnectedOrder");
  try {
    expect(await replay()).toEqual(booked);
    expect(book).toHaveBeenCalledOnce();
    await q.delete(runOperation).where(eq(runOperation.runId, replayRun));
    book.mockClear();
    expect(await replay()).toEqual(booked);
    expect(book).not.toHaveBeenCalled();
    expect(await q.select().from(purchase)).toHaveLength(1);
    expect(
      await q.select().from(expense).where(notDeleted(expense)),
    ).toHaveLength(2);
  } finally {
    book.mockRestore();
  }
});

async function registerVariantOwner(source: string, externalId: string) {
  const item = await createProductIdentityFixture(
    ctx.db,
    makeProductInput({ name: source }),
    ctx.actor,
  );
  await getDb(ctx.db).insert(entityExternalId).values({
    entityId: item.entityId,
    entityKind: "product",
    source,
    kind: "item_number",
    externalId,
    isPrimary: true,
  });
  return item;
}

it("withholds conflicting variant owners from both Shop projections", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture();
  await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder({
      ...raw,
      source: "email",
      totals: [],
      permalink_url: null,
    }),
  );
  const q = getDb(ctx.db);
  const [record] = await q.select().from(shopOrder);
  const code = parseShortcodeFor("shopOrder", record!.shortcode);
  const context = entityKernelContextSchema.parse(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
  const read = async () => [
    await executeEntity(context, {
      action: "get",
      entity: "shopOrder",
      id: code,
      missing: "error",
    }),
    await readShopOrderRawPayload(ctx.db, code),
  ];
  const variant = raw.line_items[0]!.item.id;
  await ensureExternalSources(ctx.db, ["synthetic-first", "synthetic-second"]);
  const item = await registerVariantOwner("synthetic-first", variant);
  expect(await read()).toMatchObject([
    { item: { products: [{ id: item.id }] } },
    { variantProducts: [{ variantId: variant, productId: item.id }] },
  ]);
  await registerVariantOwner("synthetic-second", variant);
  expect(await read()).toMatchObject([
    { item: { products: [] } },
    { variantProducts: [], conflictingVariantIds: [variant] },
  ]);
});

it.each(["duplicate", "conflict", "bare identifier"])(
  "holds a %s on unchanged Shop replay",
  async (mode) => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const blocker = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic notebook" }),
      ctx.actor,
    );
    const raw = shopOrderFixture(mode === "duplicate" ? 2400 : 1200);
    const line = raw.line_items[0]!;
    const mapped = await mapShopOrder(
      mode === "duplicate"
        ? {
            ...raw,
            line_items: [
              line,
              { ...line, item: { ...line.item, id: "unkeyed" } },
            ],
          }
        : raw,
    );
    const sync = async () =>
      intakeShopOrder(
        ctx.db,
        ctx.actor,
        party.id,
        await startShopSync(ctx.db, ctx.actor, party.id, "incremental"),
        mapped,
      );
    const first = await sync();
    const q = getDb(ctx.db);
    const read = () =>
      q
        .select({
          id: expense.id,
          productId: expense.productId,
          quantity: expense.productQuantity,
        })
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, first.purchaseId!),
            eq(expense.lineKind, "principal"),
            notDeleted(expense),
          ),
        )
        .orderBy(expense.id);
    const rows = await read();
    expect(rows).toHaveLength(mode === "duplicate" ? 2 : 1);
    expect(rows.every((row) => row.productId === null)).toBe(true);
    if (mode === "duplicate") {
      const linked = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Existing item" }),
        ctx.actor,
      );
      await q
        .update(expense)
        .set({ productId: linked.entityId })
        .where(eq(expense.id, rows[0]!.id));
    } else {
      const sources =
        mode === "conflict"
          ? ["synthetic-first", "synthetic-second"]
          : ["synthetic-first"];
      await ensureExternalSources(ctx.db, sources);
      for (const source of sources) {
        await registerVariantOwner(source, line.item.id);
      }
    }
    await deleteProducts(ctx.db, [blocker.entityId], ctx.actor);
    const before = await read();
    expect((await sync()).purchaseId).toBe(first.purchaseId);
    expect(await read()).toEqual(before);
  },
);

it.each(["same", "changed"] as const)(
  "preserves a soft-deleted linked Purchase on full Shopify re-sync with %s financialChecksum",
  async (checksumMode) => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const run1 = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "incremental",
    );
    const raw = shopOrderFixture(1500);
    const initial = await mapShopOrder(raw);
    const first = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      run1,
      initial,
    );
    expect(first.purchaseId).toBeTruthy();

    const q = getDb(ctx.db);
    const [original] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, first.purchaseId!));
    if (!original) throw new Error("Missing original purchase");

    const originalExpenses = await q
      .select({ shortcode: expense.shortcode })
      .from(expense)
      .where(and(eq(expense.purchaseId, original.id), notDeleted(expense)));
    await deleteExpensesWithPurchaseEffects(
      ctx.db,
      originalExpenses.map((row) =>
        parseShortcodeFor("expense", row.shortcode),
      ),
      ctx.actor,
    );
    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", original.shortcode)],
      ctx.actor,
    );

    const livePurchaseAliases = () =>
      q
        .select()
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityKind, "purchase"),
            notDeleted(entityExternalId),
          ),
        );
    expect(await livePurchaseAliases()).toEqual([]);

    const replayed = await mapShopOrder({
      ...(checksumMode === "changed" ? shopOrderFixture(1600) : raw),
      status: "completed",
      delivery_status: "delivered",
    });
    expect(
      replayed.row.financialChecksum === initial.row.financialChecksum,
    ).toBe(checksumMode === "same");

    const run2 = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "incremental",
    );
    const second = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      run2,
      replayed,
    );

    expect(second.purchaseId).toBeNull();
    const purchasesAfter = await q.select().from(purchase);
    expect(purchasesAfter).toHaveLength(1);
    expect(purchasesAfter[0]?.id).toBe(original.id);
    expect(purchasesAfter[0]?.deletedAt).not.toBeNull();
    expect(await q.select().from(expense).where(notDeleted(expense))).toEqual(
      [],
    );
    expect(await livePurchaseAliases()).toEqual([]);
    expect(await q.select().from(shopOrder)).toMatchObject([
      {
        linkedPurchaseId: original.id,
        financialChecksum:
          checksumMode === "same" ? initial.row.financialChecksum : null,
        status: "completed",
        deliveryStatus: "delivered",
      },
    ]);
    // Model a live link whose order aliases were detached on deletion.
    await q
      .update(entityIdentity)
      .set({ deletedAt: null })
      .where(eq(entityIdentity.id, original.id));
    await q
      .update(purchase)
      .set({ deletedAt: null })
      .where(eq(purchase.id, original.id));
    await q.update(run).set({ status: "completed" }).where(eq(run.id, run2));
    const run3 = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "incremental",
    );
    const restored = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      run3,
      replayed,
    );
    expect(restored.purchaseId).toBe(
      checksumMode === "changed" ? null : original.id,
    );
    const assertChangedChecksumHeld = async () => {
      expect(await shopBookingFindings(run3)).toContainEqual(
        expect.objectContaining({ kind: "source_financial_changed" }),
      );
      expect(await q.select().from(shopOrder)).toMatchObject([
        { linkedPurchaseId: original.id, financialChecksum: null },
      ]);
      expect(await q.select().from(expense).where(notDeleted(expense))).toEqual(
        [],
      );
      expect(await livePurchaseAliases()).toEqual([]);
    };
    if (checksumMode === "changed") await assertChangedChecksumHeld();
    expect(await q.select().from(purchase)).toHaveLength(1);
  },
);

it("keeps a partially_fulfilled Shop order ambiguous in resolveOrderShipmentTargets", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const mapped = await mapShopOrder({
    ...shopOrderFixture(1500),
    status: "PARTIALLY_FULFILLED",
    delivery_status: "PARTIALLY_FULFILLED",
  });
  expect(mapped.row).toMatchObject({
    status: "partially_fulfilled",
    deliveryStatus: "partially_fulfilled",
  });
  const ingested = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    runId,
    mapped,
  );
  expect(ingested.purchaseId).toBeTruthy();

  const openShipment = await insertWithShortcode(ctx.db, "shipment", {
    name: "Synthetic partial box",
    purchaseId: ingested.purchaseId!,
  });
  const match = await resolveOrderShipmentTargets(ctx.db, {
    ledgerPartyId: party.id,
    purchaseIds: [ingested.purchaseId!],
    text: "Your order has been delivered.",
  });
  expect(match).toEqual({
    kind: "ambiguous",
    candidates: [openShipment.shortcode],
    reason: "partial_order",
  });
});

it("holds a priced replay when shipment evidence disagrees with its token owner and the seller is ambiguous", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor, {
    vendor: { name: "Example parent company" },
  });
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture();
  const q = getDb(ctx.db);
  const initial = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder({ ...raw, fulfillment: { events: [shopParcelScan] } }),
    seller.id,
  );
  expect(initial.purchaseId).toBeTruthy();
  await q
    .update(shopOrder)
    .set({ linkedPurchaseId: null, vendorId: null, financialChecksum: null });
  await q
    .delete(entityExternalId)
    .where(eq(entityExternalId.source, "shopify"));
  await insertWithShortcode(ctx.db, "vendor", {
    name: "Example brand",
    website: `https://${raw.seller.domain}/collections/example-brand`,
  });
  const other = await insertWithShortcode(ctx.db, "purchase", {
    vendorId: seller.id,
    purchaserOverrideId: party.id,
    orderId: "SYN-OTHER",
    date: "2026-09-01",
  });
  await retainOrderAliases(ctx.db, other.id, [
    { source: "shopify", kind: "order_status_token", value: "disputed-token" },
  ]);
  const replay = await mapShopOrder({
    ...raw,
    permalink_url: "https://shop.example/orders/disputed-token",
  });

  await expect(
    intakeShopOrder(ctx.db, ctx.actor, party.id, run, replay),
  ).rejects.toMatchObject({ reason: "EXTERNAL_ID_CONFLICT" });
  const [stored] = await q.select().from(shopOrder);
  expect(stored?.linkedPurchaseId).toBeNull();
  expect(stored?.financialChecksum).toBeNull();
});

it("retains a refused priced upgrade without stamping its checksum or claiming a new alias", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture();
  const initial = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder({ ...raw, fulfillment: { events: [shopParcelScan] } }),
  );
  expect(initial.purchaseId).toBeTruthy();
  const q = getDb(ctx.db);
  const expensesBefore = await q.select().from(expense).orderBy(expense.id);
  const [parcel] = await q.select().from(shipment);
  expect(parcel?.purchaseId).toBe(initial.purchaseId);
  await q.update(shopOrder).set({ financialChecksum: null });
  const upgrade = await mapShopOrder({
    ...raw,
    permalink_url: "https://shop.example/orders/synthetic-conflict-alias",
    fulfillment: {
      events: [
        {
          ...shopParcelScan,
          status: "delivered",
          occurred_at: "2026-09-03T18:00:00Z",
          line_items: [{ title: raw.line_items[0]!.item.title, quantity: 1 }],
        },
      ],
    },
  });
  const book = vi
    .spyOn(orderImport, "bookConnectedOrder")
    .mockImplementation(async (_db, _actor, _runId, order) => ({
      stableOrderId: order.stableOrderId,
      outcome: "conflict",
      purchaseId: order.targetPurchaseId ?? null,
      findingCount: 1,
    }));
  try {
    for (let i = 0; i < 2; i++) {
      expect(
        await intakeShopOrder(ctx.db, ctx.actor, party.id, run, upgrade),
      ).toMatchObject({ purchaseId: null });
    }
    expect(book).toHaveBeenCalledTimes(2);
    expect(book.mock.calls[0]?.[3].targetPurchaseId).toBeDefined();
    expect(
      await q
        .select({
          purchaseId: shopOrder.linkedPurchaseId,
          checksum: shopOrder.financialChecksum,
        })
        .from(shopOrder),
    ).toEqual([{ purchaseId: initial.purchaseId, checksum: null }]);
    expect(
      await q
        .select()
        .from(entityExternalId)
        .where(eq(entityExternalId.externalId, "synthetic-conflict-alias")),
    ).toEqual([]);
    expect(await q.select().from(shipmentObservation)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          shipmentId: parcel!.id,
          event: expect.objectContaining({ kind: "delivered" }),
        }),
      ]),
    );
    expect(await q.select().from(shipmentObservation)).toHaveLength(2);
    expect(await q.select().from(shipmentItem)).toEqual([]);
    expect(await q.select().from(expense).orderBy(expense.id)).toEqual(
      expensesBefore,
    );
  } finally {
    book.mockRestore();
  }
});

it.each(["booking conflict", "recoverable refusal"] as const)(
  "retries identical finances after a %s and shipment convergence",
  async (hold) => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
    const raw = shopOrderFixture();
    const booked = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      run,
      await mapShopOrder({
        ...raw,
        id: "synthetic-parcel-purchase",
        shopify_order_id: "41002",
        permalink_url: null,
      }),
    );
    expect(booked.purchaseId).toBeTruthy();
    const q = getDb(ctx.db);
    const [target] = await q.select().from(purchase);
    const mapped = await mapShopOrder({
      ...raw,
      fulfillment: { events: [shopParcelScan] },
    });
    const book = vi
      .spyOn(orderImport, "bookConnectedOrder")
      .mockImplementation(async (_db, _actor, _runId, order) => ({
        stableOrderId: order.stableOrderId,
        outcome: "conflict",
        purchaseId: order.targetPurchaseId ?? null,
        findingCount: 1,
      }));
    try {
      if (hold === "recoverable refusal") {
        await retainUnresolvedShopOrder(
          ctx.db,
          ctx.actor,
          party.id,
          run,
          mapped,
        );
      } else {
        await intakeShopOrder(ctx.db, ctx.actor, party.id, run, mapped);
      }
      const readHeld = async () =>
        (
          await q
            .select()
            .from(shopOrder)
            .where(eq(shopOrder.shopOrderId, raw.id))
        )[0];
      const held = await readHeld();
      expect(held?.linkedPurchaseId).toBeNull();
      if (hold === "recoverable refusal") {
        // Older intake stamped the mapped checksum even after rollback.
        await q
          .update(shopOrder)
          .set({ financialChecksum: mapped.row.financialChecksum })
          .where(eq(shopOrder.shopOrderId, raw.id));
      }
      expect(await shopBookingFindings(run)).toEqual([]);
      const [parcel] = await q.select().from(shipment);
      await associateShipment(
        ctx.db,
        {
          shipmentId: parcel!.shortcode,
          purchaseId: target!.shortcode,
        },
        ctx.actor,
      );
      await propagateShipmentPurchaseToShopOrders(ctx.db, parcel!.id);
      expect((await readHeld())?.linkedPurchaseId).toBe(target!.id);

      const replay = await mapShopOrder({
        ...raw,
        permalink_url:
          "https://shop.example/orders/synthetic-after-convergence",
        fulfillment: { events: [shopParcelScan] },
      });
      expect(replay.row.financialChecksum).toBe(mapped.row.financialChecksum);
      book.mockClear();
      expect(
        await intakeShopOrder(ctx.db, ctx.actor, party.id, run, replay),
      ).toMatchObject({ purchaseId: null });
      expect(book).toHaveBeenCalledOnce();
      expect(book.mock.calls[0]?.[3].targetPurchaseId).toBe(target!.shortcode);
      expect((await readHeld())?.financialChecksum).toBeNull();
      expect(
        await q
          .select()
          .from(entityExternalId)
          .where(
            eq(entityExternalId.externalId, "synthetic-after-convergence"),
          ),
      ).toEqual([]);
    } finally {
      book.mockRestore();
    }
  },
);

it("assigns parcel items after an unpriced Shop order bridges to the parcel's Purchase", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture();
  const event = shopParcelScan;
  const booked = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder({
      ...raw,
      fulfillment: { events: [event] },
    }),
  );
  expect(booked.purchaseId).toBeTruthy();
  const q = getDb(ctx.db);
  const [parcel] = await q
    .select()
    .from(shipment)
    .where(eq(shipment.purchaseId, booked.purchaseId!));
  expect(parcel).toBeDefined();
  const [line] = await q
    .select()
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, booked.purchaseId!),
        eq(expense.lineKind, "principal"),
        notDeleted(expense),
      ),
    );
  expect(line?.productId).toBeTruthy();
  const items = () =>
    q
      .select({
        expenseId: shipmentItem.expenseId,
        productId: shipmentItem.productId,
        quantity: shipmentItem.quantity,
      })
      .from(shipmentItem)
      .where(eq(shipmentItem.shipmentId, parcel!.id));
  expect(await items()).toEqual([]);

  const unpriced = await mapShopOrder({
    ...raw,
    id: "synthetic-unpriced-fulfillment",
    shopify_order_id: "41002",
    permalink_url: null,
    totals: [],
    fulfillment: {
      events: [{ ...event, line_items: [{ title: line!.name, quantity: 1 }] }],
    },
  });
  expect(unpriced.candidate).toBeNull();
  expect(
    await intakeShopOrder(ctx.db, ctx.actor, party.id, run, unpriced),
  ).toMatchObject({ purchaseId: booked.purchaseId });
  expect(await items()).toEqual([
    { expenseId: line!.id, productId: line!.productId, quantity: 1 },
  ]);
});

it("rolls back a refused Shop twin fold in a savepoint, writes one acceptedBooking for the copy, and lets the sweep ask under $50", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const q = getDb(ctx.db);
  const card = await insertWithShortcode(ctx.db, "financialAccount", {
    name: "Synthetic Card",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: party.id,
  });
  // Paid numbered Purchase with null statedTotal and 3 equal lines (unpairable with Shop's 1 principal + adjustment).
  const paid = await insertWithShortcode(ctx.db, "purchase", {
    vendorId: seller.id,
    orderId: "SYN-7701",
    date: "2026-09-01",
    statedTotal: null,
    purchaserOverrideId: party.id,
  });
  for (const [idx, cost] of [500n, 500n, 500n].entries()) {
    await insertWithShortcode(ctx.db, "expense", {
      name: `Synthetic paid item ${idx}`,
      purchaseId: paid.id,
      cost,
      date: "2026-09-01",
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
      costType: "materials",
      trade: "other",
    });
  }
  const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
    accountId: card.id,
    kind: "purchase",
    status: "posted",
    amount: 1500n,
    postedDate: "2026-09-01",
    transactionDate: "2026-09-01",
    merchant: "Synthetic service merchant",
    proofTier: "proven",
  });
  await q.insert(financialTransactionAllocation).values({
    transactionId: charge.id,
    purchaseId: paid.id,
    amountMinor: 1500n,
  });

  const mapped = await mapShopOrder(shopOrderFixture(1500));
  const foldSpy = vi.spyOn(purchaseRepo, "foldPurchasePair");
  try {
    const out = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      mapped,
      seller.id,
    );
    expect(foldSpy).toHaveBeenCalledOnce();
    expect(out.purchaseId).toBeTruthy();
    expect(out.purchaseId).not.toBe(paid.id);

    const [orderRow] = await q
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.shopOrderId, mapped.row.shopOrderId));
    expect(orderRow?.linkedPurchaseId).toBe(out.purchaseId);
    expect(orderRow?.financialChecksum).toBe(mapped.row.financialChecksum);

    const acceptedEntries = (
      await q
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "shopOrder"),
            eq(auditLog.entityId, orderRow!.id),
          ),
        )
    ).filter((row) => row.changes && "acceptedBooking" in row.changes);
    expect(acceptedEntries).toHaveLength(1);
    expect(acceptedEntries[0]?.changes?.acceptedBooking).toEqual({
      from: null,
      to: {
        purchaseId: out.purchaseId,
        checksum: mapped.row.financialChecksum,
      },
    });
  } finally {
    foldSpy.mockRestore();
  }

  // Sweep sees the proven pair under $50, refuses fold, and asks once.
  const pass = await convergeFinanceDuplicatesPage(ctx.db);
  expect(pass.skipped).toBe(1);
  expect(pass.questionsOpened).toBe(1);
  const questions = await q.select().from(needsYouQuestion);
  expect(questions).toHaveLength(1);
});

it("propagates non-CONSTRAINT_VIOLATION errors from foldPurchasePair during intakeShopOrder", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const q = getDb(ctx.db);
  const card = await insertWithShortcode(ctx.db, "financialAccount", {
    name: "Synthetic Card",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: party.id,
  });
  const paid = await insertWithShortcode(ctx.db, "purchase", {
    vendorId: seller.id,
    orderId: "SYN-7702",
    date: "2026-09-01",
    statedTotal: null,
    purchaserOverrideId: party.id,
  });
  await insertWithShortcode(ctx.db, "expense", {
    name: "Synthetic paid line",
    purchaseId: paid.id,
    cost: 1500n,
    date: "2026-09-01",
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "vendor",
    costType: "materials",
    trade: "other",
  });
  const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
    accountId: card.id,
    kind: "purchase",
    status: "posted",
    amount: 1500n,
    postedDate: "2026-09-01",
    transactionDate: "2026-09-01",
    merchant: "Synthetic service merchant",
    proofTier: "proven",
  });
  await q.insert(financialTransactionAllocation).values({
    transactionId: charge.id,
    purchaseId: paid.id,
    amountMinor: 1500n,
  });

  const mapped = await mapShopOrder(shopOrderFixture(1500));
  const boom = new Error("Synthetic unexpected fold failure");
  const foldSpy = vi
    .spyOn(purchaseRepo, "foldPurchasePair")
    .mockRejectedValueOnce(boom);
  try {
    await expect(
      intakeShopOrder(ctx.db, ctx.actor, party.id, runId, mapped, seller.id),
    ).rejects.toThrow("Synthetic unexpected fold failure");
  } finally {
    foldSpy.mockRestore();
  }
});

it("folds a newly created Shop copy into its paid Purchase on intake, writes one acceptedBooking, retains aliases, and keeps re-sync a no-op", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
  const runId = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const q = getDb(ctx.db);
  const card = await insertWithShortcode(ctx.db, "financialAccount", {
    name: "Synthetic Card",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: party.id,
  });
  const paid = await insertWithShortcode(ctx.db, "purchase", {
    vendorId: seller.id,
    orderId: "SYN-7703",
    date: "2026-09-01",
    statedTotal: null,
    purchaserOverrideId: party.id,
  });
  await insertWithShortcode(ctx.db, "expense", {
    name: "Synthetic paid notebook",
    purchaseId: paid.id,
    cost: 1500n,
    date: "2026-09-01",
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "vendor",
    costType: "materials",
    trade: "other",
  });
  const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
    accountId: card.id,
    kind: "purchase",
    status: "posted",
    amount: 1500n,
    postedDate: "2026-09-01",
    transactionDate: "2026-09-01",
    merchant: "Synthetic service merchant",
    proofTier: "proven",
  });
  await q.insert(financialTransactionAllocation).values({
    transactionId: charge.id,
    purchaseId: paid.id,
    amountMinor: 1500n,
  });

  const mapped = await mapShopOrder(shopOrderFixture(1500));
  const first = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    runId,
    mapped,
    seller.id,
  );
  expect(first.purchaseId).toBe(paid.id);

  const livePurchases = await q
    .select()
    .from(purchase)
    .where(notDeleted(purchase));
  expect(livePurchases.map((row) => row.id)).toEqual([paid.id]);

  const [orderRow] = await q
    .select()
    .from(shopOrder)
    .where(eq(shopOrder.shopOrderId, mapped.row.shopOrderId));
  expect(orderRow?.linkedPurchaseId).toBe(paid.id);
  expect(orderRow?.financialChecksum).toBe(mapped.row.financialChecksum);

  const acceptedEntries = (
    await q
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "shopOrder"),
          eq(auditLog.entityId, orderRow!.id),
        ),
      )
  ).filter((row) => row.changes && "acceptedBooking" in row.changes);
  expect(acceptedEntries).toHaveLength(1);
  expect(acceptedEntries[0]?.changes?.acceptedBooking).toEqual({
    from: null,
    to: {
      purchaseId: paid.id,
      checksum: mapped.row.financialChecksum,
    },
  });

  const aliases = await q
    .select({ kind: entityExternalId.kind, value: entityExternalId.externalId })
    .from(entityExternalId)
    .where(
      and(
        notDeleted(entityExternalId),
        eq(entityExternalId.entityId, paid.id),
        eq(entityExternalId.source, "shopify"),
      ),
    );
  expect(aliases).toEqual(
    expect.arrayContaining([{ kind: "platform_order_id", value: "41001" }]),
  );

  // Re-sync of the exact same payload stays a no-op.
  const bookSpy = vi.spyOn(orderImport, "bookConnectedOrder");
  try {
    const second = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      mapped,
      seller.id,
    );
    expect(second.purchaseId).toBe(paid.id);
    expect(bookSpy).not.toHaveBeenCalled();
  } finally {
    bookSpy.mockRestore();
  }
});

it("books no copy when the paid Purchase already holds the Shop order's parcel", async () => {
  const { party, vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const q = getDb(ctx.db);
  const raw = {
    ...shopOrderFixture(),
    fulfillment: { events: [shopParcelScan] },
  };
  const seeded = await intakeShopOrder(
    ctx.db,
    ctx.actor,
    party.id,
    run,
    await mapShopOrder(raw),
    seller.id,
  );
  // Leave a paid, numbered Purchase holding the parcel, with no Shop order.
  await q
    .update(purchase)
    .set({ orderId: "SYN-7704" })
    .where(eq(purchase.id, seeded.purchaseId!));
  await q
    .update(entityExternalId)
    .set({ deletedAt: new Date() })
    .where(eq(entityExternalId.entityId, seeded.purchaseId!));
  await q
    .update(shopOrder)
    .set({ linkedPurchaseId: null, deletedAt: new Date() })
    .where(eq(shopOrder.linkedPurchaseId, seeded.purchaseId!));

  const mapped = await mapShopOrder({
    ...raw,
    id: "synthetic-shared-parcel",
    shopify_order_id: "41003",
    permalink_url: null,
  });
  await withMoneyLock(ctx.db, (tx) =>
    attemptShopOrder(
      tx,
      ctx.actor,
      party.id,
      run,
      mapped,
      new Date("2026-09-02T12:00:00Z"),
    ),
  );
  const [order] = await q
    .select()
    .from(shopOrder)
    .where(eq(shopOrder.shopOrderId, mapped.row.shopOrderId));
  expect(
    order!.linkedPurchaseId ??
      (await relinkUnlinkedShopOrder(ctx.db, order!.id)),
  ).toBe(seeded.purchaseId);
  expect(
    await q
      .select({ id: purchase.id })
      .from(purchase)
      .where(notDeleted(purchase)),
  ).toEqual([{ id: seeded.purchaseId }]);
});
