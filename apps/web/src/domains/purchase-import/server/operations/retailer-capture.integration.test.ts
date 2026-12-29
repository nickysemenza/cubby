import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, sourceOrderObservation } from "~/server/db/schema";

describe("retailer shortlist and durable retailer capture intake", () => {
  const ctx = withTestDb();

  it("ranks retailers with unitemized Purchases, filters by orderEvidence, and excludes itemized Purchases", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Buyer",
      kind: "member",
    });
    const bigRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Hardware Supply",
      website: "https://hardware.example.test",
      orderEvidence: "online_account",
      agentHints: {
        ordersListUrl: "https://hardware.example.test/account/orders",
      },
    });
    const smallRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Bookshop",
      website: "https://books.example.test",
      orderEvidence: "online_account",
    });
    const cafeRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Corner Cafe",
      orderEvidence: "receipt_only",
    });
    const utilityVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Power Utility",
      orderEvidence: "not_expected",
    });

    await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: bigRetailer.id,
      ledgerPartyId: member.id,
    });

    // Big retailer: 1 unitemized Purchase ($120.00) + 1 already-itemized Purchase (excluded).
    const openBig = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: bigRetailer.id,
      date: "2026-10-05",
      orderId: "SYN-HW-100",
      displayLabel: "Synthetic hardware charge",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: openBig.id,
      name: "Synthetic lump sum charge",
      date: "2026-10-05",
      cost: 12_000n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "materials",
      lineBasis: "allocation",
    });

    const itemizedBig = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: bigRetailer.id,
      date: "2026-10-06",
      orderId: "SYN-HW-101",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: itemizedBig.id,
      name: "Synthetic brass hinges",
      date: "2026-10-06",
      cost: 4_500n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "materials",
      lineBasis: "item_line",
    });

    // Small retailer: 2 unitemized Purchases ($30 + $20 = $50), newer date.
    for (const [orderId, date, amount] of [
      ["SYN-BK-1", "2026-10-12", 30],
      ["SYN-BK-2", "2026-10-15", 20],
    ] as const) {
      const p = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: smallRetailer.id,
        date,
        orderId,
        itemizationExpectation: "required",
      });
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: p.id,
        name: `Synthetic bookshop charge ${orderId}`,
        date,
        cost: BigInt(amount * 100),
        economicRole: "vendor",
        lineKind: "principal",
        costType: "materials",
        lineBasis: "allocation",
      });
    }

    // Receipt-only retailer: $80 unitemized (excluded unless includeReceiptOnly).
    const openCafe = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: cafeRetailer.id,
      date: "2026-10-10",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: openCafe.id,
      name: "Synthetic cafe charge",
      date: "2026-10-10",
      cost: 8_000n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "services",
      lineBasis: "allocation",
    });

    // Not-expected vendor: always excluded.
    const openUtility = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: utilityVendor.id,
      date: "2026-10-11",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: openUtility.id,
      name: "Synthetic utility bill",
      date: "2026-10-11",
      cost: 20_000n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "services",
      lineBasis: "allocation",
    });

    // Default order: unitemized_amount, online_account / null only.
    const byAmount = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: false,
      order: "unitemized_amount",
      limit: 20,
      ordersPerRetailer: 10,
    });
    expect(byAmount.totalRetailers).toBe(2);
    expect(byAmount.totalOpenPurchases).toBe(3);
    expect(byAmount.totalOpenAmount).toBe(170);
    expect(byAmount.retailers.map((r) => r.vendorId)).toEqual([
      bigRetailer.shortcode,
      smallRetailer.shortcode,
    ]);
    expect(byAmount.retailers[0]).toMatchObject({
      vendorId: bigRetailer.shortcode,
      vendorName: "Synthetic Hardware Supply",
      website: "https://hardware.example.test",
      ordersListUrl: "https://hardware.example.test/account/orders",
      orderEvidence: "online_account",
      openPurchaseCount: 1,
      openTotalAmount: 120,
      // A single live account at this retailer is insufficient evidence of ownership.
      account: null,
    });
    expect(byAmount.retailers[0]?.purchases).toEqual([
      expect.objectContaining({
        purchaseId: openBig.shortcode,
        blocker: "account_unresolved",
        amount: 120,
        orderNumber: "SYN-HW-100",
      }),
    ]);

    // Order by open_count puts smallRetailer (2 open) ahead of bigRetailer (1 open).
    const byCount = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: false,
      order: "open_count",
      limit: 20,
      ordersPerRetailer: 10,
    });
    expect(byCount.retailers.map((r) => r.vendorId)).toEqual([
      smallRetailer.shortcode,
      bigRetailer.shortcode,
    ]);

    const laterOrders = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: false,
      order: "open_count",
      limit: 1,
      ordersPerRetailer: 1,
      orderOffset: 1,
    });
    expect(laterOrders.retailers[0]?.purchases).toEqual(
      byCount.retailers[0]?.purchases.slice(1),
    );
    expect(laterOrders.retailers[0]?.openPurchaseCount).toBe(2);

    // includeReceiptOnly brings in cafeRetailer while still excluding not_expected.
    const withReceiptOnly = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: true,
      order: "unitemized_amount",
      limit: 20,
      ordersPerRetailer: 10,
    });
    expect(withReceiptOnly.retailers.map((r) => r.vendorId)).toEqual([
      bigRetailer.shortcode,
      cafeRetailer.shortcode,
      smallRetailer.shortcode,
    ]);

    // vendorIds filter restricts to requested retailers.
    const filtered = await readRetailerShortlist(ctx.db, {
      vendorIds: [parseShortcodeFor("vendor", smallRetailer.shortcode)],
      includeReceiptOnly: false,
      order: "most_recent",
      limit: 20,
      ordersPerRetailer: 1,
    });
    expect(filtered.totalRetailers).toBe(1);
    expect(filtered.retailers[0]?.purchases).toHaveLength(1);
    expect(filtered.retailers[0]?.purchases[0]?.orderNumber).toBe("SYN-BK-2");

    const engineering = () =>
      readRetailerShortlist(ctx.db, {
        lane: "engineering",
        includeReceiptOnly: false,
        order: "most_recent",
        limit: 1,
        ordersPerRetailer: 1,
      });
    expect((await engineering()).totalOpenPurchases).toBe(0);
    const observation = {
      purchaseId: openBig.id,
      vendorId: bigRetailer.id,
      orderKey: "synthetic-open-order",
      sourceKind: "mail_message",
      productBindings: [],
    };
    const db = repositoryQueries(ctx.db);
    await db.insert(sourceOrderObservation).values({
      ...observation,
      createdAt: new Date("2026-10-05T11:00:00Z"),
      sourceExternalKey: "first",
      checksum: "1".repeat(64),
      contentFingerprint: "2".repeat(64),
      extraction: { status: "unreadable", detail: "No readable lines" },
    });
    const review = await engineering();
    expect(review.totalOpenPurchases).toBe(1);
    expect(review.retailers[0]).toMatchObject({
      account: null,
      openTotalAmount: 120,
      purchases: [
        { purchaseId: openBig.shortcode, blocker: "review_extraction" },
      ],
    });
    await db.insert(sourceOrderObservation).values({
      ...observation,
      createdAt: new Date("2026-10-05T12:00:00Z"),
      sourceExternalKey: "second",
      checksum: "3".repeat(64),
      contentFingerprint: "4".repeat(64),
      extraction: importExtractionOutcome.parse({
        status: "ready",
        candidate: {
          orderId: "SYN-HW-100",
          orderedAt: "2026-10-05T10:00:00Z",
          merchant: "Synthetic Hardware Supply",
          currency: "USD",
          printedGrandTotal: 120,
          lines: [],
          payments: [],
          allShipmentsDelivered: true,
        },
      }),
    });
    expect((await engineering()).totalOpenPurchases).toBe(0);
  });

  it("separates verified sessions before pagination and keeps an unproven legacy assignment unresolved", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic retailer",
      orderEvidence: "online_account",
      agentHints: { ordersListUrl: "https://store.example.test/orders" },
    });
    for (const name of ["First", "Second"]) {
      const member = await insertWithShortcode(ctx.db, "ledgerParty", {
        kind: "member",
        name,
      });
      const account = await insertWithShortcode(ctx.db, "vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: member.id,
      });
      const run = await insertWithShortcode(ctx.db, "run", {
        ledgerPartyId: member.id,
        vendorId: vendor.id,
        vendorAccountId: account.id,
        actorUserId: ctx.actor.userId,
        actorName: name,
        actorEmail: "buyer@example.test",
        actorLedgerPartyShortcode: member.shortcode,
        actorLedgerPartyName: name,
        actorLedgerPartyKind: "member",
        purpose: "file_import",
        trigger: "manual",
        status: "completed",
      });
      for (const verified of name === "First" ? [true, false] : [true]) {
        const order = await insertWithShortcode(ctx.db, "purchase", {
          vendorId: vendor.id,
          vendorAccountId: account.id,
          ...(verified ? { runId: run.id } : {}),
          date: "2026-10-05",
          orderId: name + String(verified),
          displayLabel: name,
          itemizationExpectation: "required",
        });
        await insertWithShortcode(ctx.db, "expense", {
          purchaseId: order.id,
          name,
          date: "2026-10-05",
          cost: 2000n,
          economicRole: "vendor",
          lineKind: "principal",
          costType: "materials",
          lineBasis: "allocation",
        });
      }
    }
    const options = {
      includeReceiptOnly: false,
      order: "unitemized_amount",
      limit: 1,
      ordersPerRetailer: 10,
    } as const;
    const first = await readRetailerShortlist(ctx.db, {
      ...options,
      lane: "laptop",
    });
    const second = await readRetailerShortlist(ctx.db, {
      ...options,
      lane: "laptop",
      offset: 1,
    });
    expect(first.totalRetailers).toBe(1);
    expect(first.totalSessions).toBe(2);
    expect(
      [first, second]
        .map((page) => page.retailers[0]?.account?.memberName)
        .sort((a, b) => (a ?? "").localeCompare(b ?? "")),
    ).toEqual(["First", "Second"]);
    const unknown = await readRetailerShortlist(ctx.db, {
      ...options,
      lane: "unassigned",
    });
    expect(unknown.totalOpenPurchases).toBe(1);
    expect(unknown.retailers[0]?.account).toBeNull();
  });

  it("records retailer captures without settling them and replays idempotently", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });
    const retailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Outdoors Co",
      orderEvidence: "online_account",
    });
    const otherRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Other Retailer",
      orderEvidence: "online_account",
    });
    const retailerAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: retailer.id,
      ledgerPartyId: member.id,
    });
    const wrongAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: otherRetailer.id,
      ledgerPartyId: member.id,
    });

    const capturePayload = ingestRetailerCaptureInput.parse({
      orders: [
        {
          vendorId: parseShortcodeFor("vendor", retailer.shortcode),
          vendorAccountId: parseShortcodeFor(
            "vendorAccount",
            retailerAccount.shortcode,
          ),
          source: {
            externalKey: "synthetic-outdoors:ORD-CAP-7741",
          },
          orderId: "ORD-CAP-7741",
          orderedAt: "2026-10-14",
          currency: "USD",
          printedGrandTotal: 64.5,
          lines: [
            {
              title: "Synthetic Headlamp",
              amount: 49.5,
              lineKind: "principal" as const,
              costType: "tools" as const,
            },
            {
              title: "Synthetic Shipping",
              amount: 15,
              lineKind: "shipping" as const,
              costType: "services" as const,
            },
          ],
          payments: [
            {
              amount: 64.5,
              chargedAt: "2026-10-14T12:00:00Z",
              tender: "card" as const,
              cardLastFour: "4242",
            },
          ],
        },
      ],
    });

    // Mismatched VendorAccount is rejected before writing any evidence.
    await expect(
      ingestRetailerCapture(ctx.db, ctx.actor, member.id, {
        orders: [
          {
            ...capturePayload.orders[0]!,
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              wrongAccount.shortcode,
            ),
          },
        ],
      }),
    ).rejects.toThrow(/does not belong to Vendor/);

    const q = repositoryQueries(ctx.db);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(0);

    const order = capturePayload.orders[0]!;
    await expect(
      ingestRetailerCapture(ctx.db, ctx.actor, member.id, {
        orders: [
          { ...order, defaultTrade: "other" },
          { ...order, defaultTrade: "plumbing" },
        ],
      }),
    ).rejects.toThrow(/conflicting defaultTrade assignments/);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(0);

    // The intake only records evidence; its caller settles it.
    const first = await ingestRetailerCapture(ctx.db, ctx.actor, member.id, {
      orders: [order, order],
    });
    expect(first.ingestedCount).toBe(1);
    expect(first.replayedCount).toBe(1);
    expect(first.items).toEqual([
      expect.objectContaining({
        externalKey: "synthetic-outdoors:ORD-CAP-7741",
        orderId: "ORD-CAP-7741",
        vendorId: retailer.shortcode,
        status: "ingested",
        recordedDecisionCount: 1,
      }),
      expect.objectContaining({
        observationId: first.items[0]?.observationId,
        status: "replayed",
        recordedDecisionCount: 0,
      }),
    ]);

    expect(
      await q
        .select()
        .from(purchase)
        .where(and(eq(purchase.vendorId, retailer.id), notDeleted(purchase))),
    ).toHaveLength(0);

    // Identical replay is idempotent: zero duplicate observations.
    const replay = await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id,
      capturePayload,
    );
    expect(replay.ingestedCount).toBe(0);
    expect(replay.replayedCount).toBe(1);
    expect(replay.items[0]?.status).toBe("replayed");
    expect(replay.items[0]?.checksum).toBe(first.items[0]?.checksum);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(1);
  });
});
