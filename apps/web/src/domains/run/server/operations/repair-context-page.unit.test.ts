import { describe, expect, it } from "vite-plus/test";

import { repairContextPage } from "./repair-context-page";

describe("repair evidence continuation", () => {
  it("keeps the account cursor and all evidence across byte-limited reads and rejects stale continuations", async () => {
    const emails = Array.from({ length: 1300 }, (_, i) => ({
      shortcode: "EML-" + i,
      subject: "茶".repeat(120),
    }));
    const order = {
      id: crypto.randomUUID(),
      shortcode: "PUR-1234",
      vendorName: "Synthetic",
      vendorWebsite: null,
      orderId: "SYN-1234",
      orderUrl: null,
      purchaseDate: null,
      statedTotal: null,
      currency: null,
      notes: null,
      locatorDetailUrl: null,
      expenses: [],
      products: [],
      linkedTransactions: [],
      emails,
      shipments: [],
      shopOrders: [{ shortcode: "SHP-1234", source: "shopify", name: "Order" }],
    };
    const input = {
      targetKind: "vendor_account" as const,
      mode: "repair" as const,
      purchase: null,
      product: null,
      vendorAccount: {
        shortcode: "ACC-1234",
        vendorName: "Synthetic",
        vendorWebsite: null,
        savedOrderUrls: [],
        knownOrderIds: ["SYN-1234"],
        nextAfterPurchase: order.shortcode,
        purchases: [order],
        catalogCandidates: [],
      },
      allowedOrigins: [],
      initialUrl: null,
      hasConnectedBrowser: false,
    };
    const many = Array.from({ length: 25 }, (_, index) => ({
      ...order,
      shortcode: "PUR-" + (2000 + index),
      orderId: "ORD-" + index,
      notes: "x".repeat(8192),
      emails: [],
    }));
    const large = await repairContextPage({
      ...input,
      vendorAccount: {
        ...input.vendorAccount,
        purchases: many,
        remainingPurchases: 3,
        knownOrderIds: many.map((row) => row.orderId),
      },
    });
    const index = large.vendorAccount!;
    expect(index.purchases.length).toBeGreaterThan(0);
    expect(index.purchases.length).toBeLessThan(many.length);
    expect(index.remainingPurchases).toBe(28 - index.purchases.length);
    expect(index.nextAfterPurchase).toBe(index.purchases.at(-1)?.shortcode);
    expect(index.knownOrderIds).toEqual(
      index.purchases.map((row) => row.orderId),
    );
    const first = await repairContextPage(input);
    expect(first.nextEvidence).toBeDefined();
    const rows = [];
    let page = first;
    for (let i = 0; i < 10; i++) {
      const text = JSON.stringify(page);
      expect(text).not.toContain(order.id);
      expect(new TextEncoder().encode(text).length).toBeLessThan(256 * 1024);
      expect(page.vendorAccount?.nextAfterPurchase).toBe(order.shortcode);
      rows.push(...(page.vendorAccount?.purchases ?? []));
      if (!page.nextEvidence) break;
      page = await repairContextPage(input, page.nextEvidence);
    }
    expect(page.nextEvidence).toBeUndefined();
    expect(rows.flatMap((row) => row.emails)).toEqual(emails);
    expect(rows.flatMap((row) => row.shopOrders)).toEqual(order.shopOrders);
    emails.pop();
    await expect(repairContextPage(input, first.nextEvidence)).rejects.toThrow(
      "evidence changed",
    );
  });
});
