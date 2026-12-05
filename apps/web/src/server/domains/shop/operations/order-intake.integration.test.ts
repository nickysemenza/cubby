import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  product,
  purchase,
  expense,
  shopOrder,
  sourceOrderObservation,
  entityExternalId,
  vendorAccount,
  purchasePaymentEvidence,
} from "~/server/db/schema";
import {
  memberImportWorld,
  memberImport,
  retainedMailFixture,
  mailSource,
} from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { normalizePaymentSet } from "~/server/domains/purchase-import/policy/retained-payments";
import { readMailCoverage } from "~/server/domains/purchase-import/repo/gmail/mail-coverage";
import { connectedOrderPurchaserProof } from "~/server/domains/purchase-import/repo/purchaser-evidence";
import { resolveVendorNames } from "~/server/domains/vendor/repo/vendor";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { startShopSync } from "../operations/sync";
import { mapShopOrder } from "../policy/order";
import { shopOrderFixture } from "../policy/order.fixtures";
import { intakeShopOrder } from "./order-intake";

const ctx = withTestDb();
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
    expect(expenses.map((x) => [x.lineKind, x.cost]).sort()).toEqual([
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
    expect(await q.select().from(shopOrder)).toMatchObject([
      {
        financialChecksum: mapped.row.financialChecksum,
        deliveryStatus: "delivered",
        linkedPurchaseId: purchases[0]!.id,
      },
    ]);
    expect(await q.select().from(purchase)).toEqual(purchases);
    expect(await q.select().from(expense)).toEqual(expenses);
    const materialized = (await q.select().from(shopOrder))[0]!;
    expect(
      await connectedOrderPurchaserProof(ctx.db, {
        member: party.id,
        vendorId: purchases[0]!.vendorId!,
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
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toMatchObject([{ orderId: "SYNTHETIC-42", statedTotal: 1500n }]);
    expect(
      (await q.select().from(expense).where(notDeleted(expense)))
        .map((row) => row.lineKind)
        .sort(),
    ).toEqual(["discount", "principal", "shipping", "tax"]);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(2);
    const legs = normalizePaymentSet(
      await q.select().from(purchasePaymentEvidence),
    );
    expect(legs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amountMinor: 1000n, tender: "card" }),
        expect.objectContaining({ amountMinor: 500n, tender: "stored_value" }),
      ]),
    );
    expect(legs).toHaveLength(2);
  },
);
it("materializes email leads and links a unique matching purchase without booking", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const run = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture(),
    q = getDb(ctx.db);
  const lead = await mapShopOrder({
    ...raw,
    id: "synthetic-lead",
    source: "email",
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
  await intakeShopOrder(ctx.db, ctx.actor, party.id, run, lead);
  expect(
    await q
      .select()
      .from(shopOrder)
      .where(and(eq(shopOrder.source, "email"), notDeleted(shopOrder))),
  ).toMatchObject([{ linkedPurchaseId: purchases[0]!.id }]);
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
