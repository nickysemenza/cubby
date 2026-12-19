import { purchaseShortcode } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { accountIndex } from "~/domains/retailer-capture/server/policy/repair-account-index";

import { repairContextPage } from "./repair-context-page";

describe("repair evidence continuation", () => {
  it("pages product listings and identifiers without dropping or repeating evidence", async () => {
    const listingUrls = Array.from(
      { length: 600 },
      (_, i) => "https://shop.example/item/" + i + "/" + "a".repeat(330),
    );
    const externalIds = listingUrls.map((url, i) => ({
      url,
      provider: "synthetic",
      externalId: String(i),
    }));
    const input = {
      targetKind: "product" as const,
      mode: "investigate" as const,
      purchase: null,
      vendorAccount: null,
      product: {
        shortcode: "PRD-1234",
        name: "Synthetic kettle",
        notes: null,
        brand: null,
        hasImage: false,
        listingUrls,
        externalIds,
      },
      allowedOrigins: [],
      initialUrl: null,
      hasConnectedBrowser: false,
    };
    // A single large field cannot be split. Keep it intact when it fits
    // the hard ceiling, including when the page has no collection rows.
    const atomic = {
      ...input,
      product: {
        ...input.product,
        listingUrls: [],
        externalIds: [],
        notes: "茶".repeat(21000),
      },
    };
    expect(await repairContextPage(atomic)).toEqual(atomic);
    const batch = listingUrls.slice(0, 50);
    const largeFixed = await repairContextPage({
      ...atomic,
      product: { ...atomic.product, listingUrls: batch },
    });
    expect(largeFixed.product?.listingUrls).toEqual(batch);
    expect(largeFixed.nextEvidence).toBeUndefined();
    await expect(
      repairContextPage({
        ...atomic,
        product: { ...atomic.product, notes: "茶".repeat(70000) },
      }),
    ).rejects.toThrow(/exceeds/);
    const urls: string[] = [];
    const keys: { provider: string; externalId: string; url: string | null }[] =
      [];
    let page = await repairContextPage(input);
    expect(page.nextEvidence).toBeDefined();
    for (let i = 0; i < 24; i++) {
      expect(
        new TextEncoder().encode(JSON.stringify(page)).byteLength,
      ).toBeLessThanOrEqual(48 * 1024);
      urls.push(...page.product!.listingUrls);
      keys.push(...page.product!.externalIds);
      if (!page.nextEvidence) break;
      page = await repairContextPage(input, page.nextEvidence);
    }
    expect(urls).toEqual(listingUrls);
    expect(keys).toEqual(externalIds);
  });

  it("keeps the account cursor and all evidence across byte-limited reads and rejects stale continuations", async () => {
    const emails = Array.from({ length: 1300 }, (_, i) => ({
      shortcode: "EML-" + i,
      subject: "茶".repeat(120),
      receiptAvailable: i % 2 === 0,
    }));
    const order = {
      id: crypto.randomUUID(),
      shortcode: "PUR-6789",
      vendorShortcode: null,
      vendorAccountShortcode: null,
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
      products: [
        {
          shortcode: "PRD-2222",
          name: "Synthetic",
          brand: null,
          model: null,
          hasImage: false,
          explicitLink: false,
          acquisitionConfirmed: false,
          gaps: [],
          identifiers: Array.from({ length: 900 }, (_, i) => ({
            source: "synthetic",
            kind: "manufacturer_part" as const,
            externalId: "SKU-" + i,
          })),
        },
      ],
      linkedTransactions: [],
      emails,
      shipments: [
        {
          shortcode: "SHM-2345",
          itemConflict: true as const,
          purpose: "incoming",
          carrier: null,
          trackingNumber: null,
          otherTrackingNumbers: [],
          events: Array.from({ length: 90 }, (_, i) => ({
            kind:
              i % 2 ? ("carrier_possession" as const) : ("delivered" as const),
            basis: "stated_event" as const,
            time: { kind: "date" as const, value: "2026-10-01" },
          })),
          items: Array.from({ length: 850 }, (_, i) => ({
            productShortcode: "PRD-" + i,
            quantity: i + 1,
            expenseShortcode: null,
          })),
        },
      ],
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
        savedOrderUrls: Array.from(
          { length: 160 },
          (_, i) =>
            "https://store.example/orders/" + i + "/" + "a".repeat(1750),
        ),
        unassignedBookings: [
          {
            purchaseShortcode: purchaseShortcode.parse("PUR-ABCD"),
            purchaseDate: "2026-02-01",
            postedUsd: 27,
          },
        ],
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
      shipments: [],
      products: [],
    }));
    const index = accountIndex(many, 28);
    expect(index.purchases.length).toBeGreaterThan(0);
    expect(index.purchases.length).toBeLessThan(many.length);
    expect(index.remainingPurchases).toBe(28 - index.purchases.length);
    expect(index.nextAfterPurchase).toBe(index.purchases.at(-1)?.shortcode);
    expect(index.knownOrderIds).toEqual(
      index.purchases.map((row) => row.orderId),
    );
    const first = await repairContextPage(input);
    expect(first.nextEvidence).toBeDefined();
    // A script can pick up a direct cursor and hand it back without rereading
    // the same prefix, resetting the revision or exceeding the tool budget.
    const script = await repairContextPage(
      input,
      first.nextEvidence,
      undefined,
      "script",
    );
    const links = first.vendorAccount!.savedOrderUrls;
    const extra = script.vendorAccount!.savedOrderUrls;
    expect(extra.length).toBeGreaterThan(links.length * 3);
    expect(
      new TextEncoder().encode(JSON.stringify(script)).byteLength,
    ).toBeLessThanOrEqual(192 * 1024);
    expect(script.nextEvidence?.revision).toBe(first.nextEvidence?.revision);
    const direct = await repairContextPage(input, script.nextEvidence);
    const combined = [
      ...links,
      ...extra,
      ...direct.vendorAccount!.savedOrderUrls,
    ];
    expect(combined).toEqual(
      input.vendorAccount.savedOrderUrls.slice(0, combined.length),
    );
    // Identical matching rows cannot turn a filtered read into a full scan.
    const filtered = {
      ...input,
      vendorAccount: {
        ...input.vendorAccount,
        filteredOrderNumbers: ["SYN-1234"],
      },
    };
    const partial = await repairContextPage(filtered, undefined, "PUR-2345");
    expect(partial.nextSelection).toEqual({
      orderNumbers: ["SYN-1234"],
      afterPurchase: "PUR-2345",
      evidenceCursor: partial.nextEvidence,
    });
    expect(partial.vendorAccount?.filteredOrderNumbers).toEqual(["SYN-1234"]);
    expect(partial.nextEvidence).toBeDefined();
    await expect(
      repairContextPage(input, partial.nextEvidence),
    ).rejects.toThrow("The evidence changed");
    const rows = [];
    const destinations = [];
    const bookings = [];
    let page = first;
    for (let i = 0; i < 24; i++) {
      const text = JSON.stringify(page);
      expect(text).not.toContain(order.id);
      expect(new TextEncoder().encode(text).length).toBeLessThan(256 * 1024);
      expect(page.vendorAccount?.nextAfterPurchase).toBe(order.shortcode);
      destinations.push(...page.vendorAccount!.savedOrderUrls);
      bookings.push(...(page.vendorAccount!.unassignedBookings ?? []));
      rows.push(...(page.vendorAccount?.purchases ?? []));
      if (!page.nextEvidence) break;
      page = await repairContextPage(input, page.nextEvidence);
    }
    expect(page.nextEvidence).toBeUndefined();
    expect(page.nextSelection).toEqual({ afterPurchase: order.shortcode });
    expect(destinations).toEqual(input.vendorAccount.savedOrderUrls);
    expect(bookings).toEqual(input.vendorAccount.unassignedBookings);
    expect(rows.flatMap((row) => row.emails)).toEqual(emails);
    expect(rows.flatMap((row) => row.shopOrders)).toEqual(order.shopOrders);
    expect(
      rows.flatMap((row) => row.shipments.flatMap((parcel) => parcel.items)),
    ).toEqual(order.shipments[0]!.items);
    expect(
      rows.flatMap((row) =>
        row.products.flatMap((product) => product.identifiers),
      ),
    ).toEqual(order.products[0]!.identifiers);
    expect(
      rows.flatMap((row) => row.shipments.flatMap((parcel) => parcel.events)),
    ).toEqual(order.shipments[0]!.events);
    const parcels = rows.flatMap((row) => row.shipments);
    expect(parcels.length).toBeGreaterThan(1);
    expect(parcels.every((parcel) => parcel.itemConflict)).toBe(true);
    // A sibling edit can resolve a conflict without changing any item here.
    const corrected = structuredClone(input);
    Reflect.deleteProperty(
      corrected.vendorAccount.purchases[0]!.shipments[0]!,
      "itemConflict",
    );
    await expect(
      repairContextPage(corrected, first.nextEvidence),
    ).rejects.toThrow("evidence changed");
    emails.pop();
    await expect(repairContextPage(input, first.nextEvidence)).rejects.toThrow(
      "evidence changed",
    );
  });
});
