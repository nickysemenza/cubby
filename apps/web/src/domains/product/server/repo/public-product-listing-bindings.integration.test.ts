import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  ORIGIN,
  purchaseGapFixture,
} from "~/domains/retailer-capture/server/operations/admit-purchase-gap.fixtures";
import { recordProductEvidence } from "~/domains/retailer-capture/server/repo/product-evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  entityExternalId,
  expense,
  externalSource,
  inventoryEntry,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";

import {
  readAcceptedProductListingEvidence,
  readPublicProductListingBindings,
} from "./public-product-listing-bindings";

describe("public Product listing authority", () => {
  const ctx = withTestDb();
  const { household, partnerOf, q } = purchaseGapFixture(ctx);

  it("scopes accepted line URLs and persisted catalog URLs to a live member-owned acquisition", async () => {
    const home = await household();
    const peer = await partnerOf(home);
    const orderId = "SYN-LISTING-1";
    const order = await home.order(orderId);
    const name = "Synthetic Trail Kettle";
    const good = await insert(ctx.db, "product", { name });
    const line = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      productId: good.id,
      name,
      date: order.date,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      cost: 1_999n,
    });
    const source = "synthetic-listing-store";
    const sku = "SYN-KETTLE";
    const url = `${ORIGIN}/products/kettle`;
    const catalogUrl = `${ORIGIN}/catalog/kettle`;
    await q().insert(externalSource).values({
      slug: source,
      label: "Synthetic store",
      vendorId: home.vendor.id,
      issuer: true,
    });
    await q().insert(entityExternalId).values({
      entityKind: "product",
      entityId: good.id,
      source,
      kind: "retailer_sku",
      externalId: sku,
      url: catalogUrl,
      isPrimary: true,
    });
    const read = () =>
      readPublicProductListingBindings(ctx.db, home.primary.member, good.id);
    expect(await read()).toMatchObject([
      {
        url: catalogUrl,
        identifier: { source, kind: "retailer_sku", externalId: sku },
      },
    ]);
    await q()
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: home.party.id,
        purchaseId: order.id,
        vendorId: home.vendor.id,
        orderKey: orderId,
        sourceKind: "vendor_export",
        sourceExternalKey: orderId,
        checksum: await sha256Hex("synthetic listing receipt"),
        contentFingerprint: await sha256Hex("synthetic accepted listing"),
        productBindings: [
          {
            lineIndex: 0,
            stableLineId: "synthetic-line",
            productId: good.id,
            legacyExpenseId: line.id,
          },
        ],
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            orderedAt: order.date,
            merchant: "Synthetic store",
            currency: "USD",
            printedGrandTotal: 39.98,
            lines: [
              {
                title: name,
                amount: 19.99,
                lineKind: "principal",
                costType: "materials",
                sku,
                productUrl: url,
              },
              {
                title: name,
                amount: 19.99,
                lineKind: "principal",
                costType: "materials",
                sku,
                productUrl: "https://other.example.com/products/kettle",
              },
            ],
            payments: [],
          },
        },
      });
    expect(await read()).toMatchObject([
      { url: catalogUrl },
      { url, issuer: source, lineName: name, sku },
    ]);
    expect(
      await readAcceptedProductListingEvidence(ctx.db, home.primary.member, [
        good.id,
      ]),
    ).toMatchObject({
      [good.id]: [{ url, sku }],
    });
    expect(
      await readPublicProductListingBindings(
        ctx.db,
        peer.primary.member,
        good.id,
      ),
    ).toEqual([]);
    await q()
      .update(expense)
      .set({ productId: null })
      .where(eq(expense.id, line.id));
    expect(await read()).toEqual([]);
  });

  it.each([
    {
      title: "the exact order host",
      orderHost: "us.store.merchant.example.com",
      listingHost: "us.store.merchant.example.com",
      authorized: true,
      direct: true,
    },
    {
      title: "a receipt without a listing URL",
      orderHost: "us.store.merchant.example.com",
      listingHost: null,
      authorized: true,
      direct: false,
    },
    {
      title: "an unproved sibling host",
      orderHost: "us.store.merchant.example.com",
      listingHost: "eu.store.merchant.example.com",
      authorized: true,
      direct: false,
    },
    {
      title: "an unusable offer URL on the exact order host",
      orderHost: "us.store.merchant.example.com",
      listingHost: "us.store.merchant.example.com",
      query: "?id=SYN-OTHER",
      authorized: true,
      direct: false,
    },
    {
      title: "an order host with a misleading suffix",
      orderHost: "foreign-merchant.example.com",
      listingHost: "foreign-merchant.example.com",
      authorized: false,
      direct: false,
    },
    {
      title: "a different order number",
      orderHost: "us.store.merchant.example.com",
      listingHost: "us.store.merchant.example.com",
      receiptOrderId: "SYN-OTHER-ORDER",
      authorized: false,
      direct: false,
    },
  ])(
    "scopes accepted receipt authority for $title",
    async ({
      orderHost,
      listingHost,
      authorized,
      direct,
      receiptOrderId,
      query,
    }) => {
      const home = await household();
      const peer = await partnerOf(home);
      const rootHost = "merchant.example.com";
      await q()
        .update(vendor)
        .set({
          website: `https://${rootHost}`,
          browserDomains: [],
          orderUrlTemplate: `https://${orderHost}/orders/{orderId}`,
        })
        .where(eq(vendor.id, home.vendor.id));
      const orderId = "SYN-LISTING-HOST";
      const order = await home.order(orderId);
      const name = "Synthetic Travel Mug";
      const good = await insert(ctx.db, "product", { name });
      const line = await insert(ctx.db, "expense", {
        purchaseId: order.id,
        productId: good.id,
        name,
        date: order.date,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        cost: 1_999n,
      });
      const source = "synthetic-listing-issuer";
      const sku = listingHost ? "SYN-MUG" : null;
      const url =
        listingHost &&
        `https://${listingHost}/products/travel-mug${query ?? ""}`;
      await q()
        .insert(externalSource)
        .values([
          {
            slug: source,
            label: "Synthetic store",
            vendorId: home.vendor.id,
            issuer: true,
          },
          { slug: "synthetic-historical-store", label: "Synthetic store" },
        ]);
      await q()
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: home.party.id,
          purchaseId: order.id,
          vendorId: home.vendor.id,
          orderKey: orderId,
          sourceKind: "vendor_export",
          sourceExternalKey: orderId,
          checksum: await sha256Hex("synthetic store-host receipt"),
          contentFingerprint: await sha256Hex(
            "synthetic store-host accepted listing",
          ),
          productBindings: [
            {
              lineIndex: 0,
              stableLineId: "synthetic-line",
              productId: good.id,
              legacyExpenseId: line.id,
            },
          ],
          extraction: {
            status: "ready",
            candidate: {
              orderId: receiptOrderId ?? `#${orderId.toLowerCase()}`,
              orderedAt: order.date,
              merchant: "Synthetic store",
              currency: "USD",
              printedGrandTotal: 19.99,
              lines: [
                {
                  title: name,
                  amount: 19.99,
                  lineKind: "principal",
                  costType: "materials",
                  ...(sku && { sku }),
                  ...(url && { productUrl: url }),
                },
              ],
              payments: [],
            },
          },
        });
      const binding = {
        productId: good.id,
        lineName: name,
        sku,
        issuer: source,
        identifier: null,
        ...(url && !direct && { unusableUrl: true }),
      };
      expect(
        await readPublicProductListingBindings(
          ctx.db,
          home.primary.member,
          good.id,
        ),
      ).toEqual(
        direct
          ? [{ ...binding, host: orderHost, url }]
          : [
              { ...binding, host: rootHost, url: null },
              ...(authorized
                ? [{ ...binding, host: orderHost, url: null }]
                : []),
            ],
      );
      expect(
        await readAcceptedProductListingEvidence(ctx.db, home.primary.member, [
          good.id,
        ]),
      ).toEqual({
        [good.id]: [
          {
            vendorId: home.vendor.id,
            url: direct ? url : null,
            sku,
            ...(!direct && authorized && { orderHost }),
          },
        ],
      });
      expect(
        await readPublicProductListingBindings(
          ctx.db,
          peer.primary.member,
          good.id,
        ),
      ).toEqual([]);
    },
  );

  it("uses catalog listings for inventory owners without extending receipt authority", async () => {
    const home = await household();
    const peer = await partnerOf(home);
    const good = await insert(ctx.db, "product", {
      name: "Synthetic Trail Kettle",
    });
    const shelf = await insert(ctx.db, "location", {
      name: "Synthetic shelf",
      type: "room",
    });
    const stock = await insert(ctx.db, "inventory", {
      productId: good.id,
      locationId: shelf.id,
      amountValue: 1,
      amountUnit: "each",
      ownershipMode: "explicit",
      ownerLedgerPartyId: home.party.id,
    });
    const source = "synthetic-inventory-store";
    const sku = "SYN-STOCK-KETTLE";
    const url = `${ORIGIN}/catalog/stock-kettle`;
    await q().insert(externalSource).values({
      slug: source,
      label: "Synthetic inventory store",
      vendorId: home.vendor.id,
      issuer: true,
    });
    await q().insert(entityExternalId).values({
      entityKind: "product",
      entityId: good.id,
      source,
      kind: "retailer_sku",
      externalId: sku,
      url,
      isPrimary: true,
    });
    const read = (member = home.primary.member) =>
      readPublicProductListingBindings(ctx.db, member, good.id);
    const expected = [
      { url, identifier: { source, kind: "retailer_sku", externalId: sku } },
    ];
    expect(await read()).toMatchObject(expected);
    expect(await read(peer.primary.member)).toEqual([]);
    const browserUrl = `${ORIGIN}/products/receipt-only-kettle`;
    await recordProductEvidence(ctx.db, home.primary.member, {
      productId: good.id,
      vendorId: home.vendor.id,
      url: browserUrl,
      sku,
    });
    expect(await read()).toMatchObject(expected);
    expect(
      await readAcceptedProductListingEvidence(ctx.db, home.primary.member, [
        good.id,
      ]),
    ).toEqual({});
    await q()
      .update(inventoryEntry)
      .set({ ownerLedgerPartyId: peer.party.id })
      .where(eq(inventoryEntry.id, stock.id));
    expect(await read()).toEqual([]);
    expect(await read(peer.primary.member)).toMatchObject(expected);
  });
});
