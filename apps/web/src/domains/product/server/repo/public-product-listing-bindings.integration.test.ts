import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  ORIGIN,
  purchaseGapFixture,
} from "~/domains/retailer-capture/server/operations/admit-purchase-gap.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  entityExternalId,
  expense,
  externalSource,
  sourceOrderObservation,
} from "~/server/db/schema";

import { readPublicProductListingBindings } from "./public-product-listing-bindings";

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
});
