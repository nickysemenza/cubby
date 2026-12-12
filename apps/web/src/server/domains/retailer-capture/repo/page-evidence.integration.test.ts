import type { PageEvidence } from "@cubby/schemas/retailer-intake";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { retailerPageEvidence } from "~/server/db/retailer-capture-schema";
import {
  financialTransaction,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import { captureForDatabase } from "../operations/capture-routes";
import { readCapturedOrder } from "../operations/order-detail";
import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import {
  insertMemberGrant,
  resolveMemberBinding,
  revokeMemberGrant,
} from "./grants";
import { recordPageEvidence } from "./page-evidence";

// All members, retailers, orders, products and amounts are synthetic.
describe("recordPageEvidence", () => {
  const ctx = withTestDb();
  const ORDER = "111-0000000-0000001";
  const PAID = "111-0000000-0000003";
  const IMAGE = "https://m.media-amazon.com/images/I/synthetic.jpg";

  async function setup() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const other = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Other member",
    });
    const vendor = await insert(db, "vendor", {
      name: "Synthetic retailer",
      website: "https://www.amazon.com",
    });
    const account = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
    });
    const foreign = await insert(db, "vendorAccount", {
      ledgerPartyId: other.id,
      vendorId: vendor.id,
    });
    const binding = await resolveMemberBinding(
      db,
      { userId: actor.userId, ledgerPartyId: party.id },
      "amazon",
      { id: account.id },
    );
    if (!binding) throw new Error("Missing test account");
    const token = mintCaptureToken();
    const grant = await insertMemberGrant(
      db,
      binding,
      await captureTokenHash(token),
    );
    const endpoint = captureForDatabase(db);
    const post = (path: "history" | "retailer", body: unknown) =>
      endpoint[path].POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/" + path, {
          method: "POST",
          headers: {
            Authorization: "CubbyCapture " + token,
            origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      });
    return {
      db,
      party,
      other,
      vendor,
      account,
      foreign,
      grant,
      /** A list card: the order is known, with the products it names. */
      card: (orderId: string, products: string[], returnStatus?: "started") =>
        post("history", {
          version: 1,
          orders: [
            {
              orderId,
              kind: "Amazon",
              orderedAt: "2026-01-15",
              total: 10,
              products,
              returnStatus,
            },
          ],
        }),
      /** A detail receipt of one line that links its product. */
      receipt: (orderId: string, overrides: Record<string, unknown> = {}) =>
        post("retailer", {
          version: 1,
          client: "chrome_extension",
          order: {
            retailer: "amazon",
            orderId,
            pageUrl:
              "https://www.amazon.com/your-orders/order-details?orderID=" +
              orderId,
            orderedAt: "2026-01-15",
            currency: "USD",
            grandTotal: 10,
            lines: [
              {
                title: "Synthetic Widget",
                quantity: 1,
                amount: 10,
                productUrl: "https://www.amazon.com/dp/B000000002",
              },
            ],
            extractorVersion: "amazon-1",
            ...overrides,
          },
        }),
      record: (...items: PageEvidence[]) =>
        withTransactionDatabase(db, (tx) =>
          recordPageEvidence(tx, binding, grant.id, items),
        ),
      /** Every stored row as `identity: hold code`, accepted rows included. */
      stored: async () =>
        (
          await repositoryQueries(db)
            .select({
              identity: retailerPageEvidence.identity,
              hold: retailerPageEvidence.hold,
            })
            .from(retailerPageEvidence)
        )
          .map((row) => `${row.identity}: ${row.hold ?? "accepted"}`)
          .sort(),
    };
  }

  const product = (overrides: Partial<PageEvidence> = {}) =>
    ({
      kind: "product",
      orderId: ORDER,
      asin: "B000000001",
      title: "Synthetic Widget",
      ...overrides,
    }) as PageEvidence;
  const giftCard = (reference: string, amount: number, occurredAt: string) =>
    ({
      kind: "gift_card",
      orderId: PAID,
      reference,
      amount,
      occurredAt,
    }) as const;

  it("accepts, replays and holds reads of a known order without writing records", async () => {
    const s = await setup();
    expect(await s.record(product())).toEqual({
      saved: 0,
      replayed: 0,
      held: 1,
    });
    expect(await s.stored()).toEqual([]);

    expect((await s.card(ORDER, ["B000000001"])).status).toBe(200);
    expect(await s.record(product())).toMatchObject({ saved: 1, held: 0 });
    expect(await s.record(product())).toMatchObject({ saved: 0, replayed: 1 });
    // A later page adds facts the first one lacked; the bare read then replays.
    expect(
      await s.record(product({ brand: "Synthetic Co", imageUrl: IMAGE })),
    ).toMatchObject({ saved: 1 });
    expect(await s.record(product())).toMatchObject({ replayed: 1 });
    // A different title is kept aside once and never replaces the saved one.
    const renamed = product({ title: "Another Widget" });
    expect(await s.record(renamed, renamed)).toMatchObject({ held: 2 });
    expect(await s.record(product({ asin: "B000000009" }))).toMatchObject({
      held: 1,
    });

    const shipment = (status: "shipped" | "delivered" | "in_transit") =>
      ({
        kind: "shipment",
        orderId: ORDER,
        tracking: "TBA000000000001",
        status,
      }) as const;
    expect(
      await s.record(shipment("shipped"), shipment("delivered")),
    ).toMatchObject({ saved: 2 });
    expect(await s.record(shipment("in_transit"))).toMatchObject({ held: 1 });

    const back = (status: "started" | "refunded", amount?: number) =>
      ({
        kind: "return",
        orderId: ORDER,
        reference: "return-1",
        status,
        amount,
      }) as const;
    expect(await s.record(back("started"))).toMatchObject({ saved: 1 });
    expect(await s.record(back("refunded", 4))).toMatchObject({ saved: 1 });
    expect(await s.record(back("refunded"))).toMatchObject({ replayed: 1 });
    expect(await s.record(back("started"), back("refunded", 5))).toMatchObject({
      held: 2,
    });

    expect(await s.stored()).toEqual([
      "B000000001: accepted",
      "B000000001: contradiction",
      "B000000009: asin_not_in_order",
      "TBA000000000001: accepted",
      "TBA000000000001: contradiction",
      "return-1: accepted",
      "return-1: contradiction",
      "return-1: contradiction",
    ]);
    expect(
      (await readCapturedOrder(s.db, s.party.id, ORDER))?.pageEvidence,
    ).toEqual([
      {
        kind: "product",
        orderId: ORDER,
        asin: "B000000001",
        title: "Synthetic Widget",
        brand: "Synthetic Co",
        imageUrl: IMAGE,
      },
      {
        kind: "return",
        orderId: ORDER,
        reference: "return-1",
        status: "refunded",
        amount: 4,
      },
      {
        kind: "shipment",
        orderId: ORDER,
        tracking: "TBA000000000001",
        status: "delivered",
      },
    ]);
    expect(await readCapturedOrder(s.db, s.other.id, ORDER)).toBeNull();
    const q = repositoryQueries(s.db);
    expect(await q.select().from(sourceOrderObservation)).toEqual([]);
    expect(await q.select().from(purchase)).toEqual([]);
    expect(await q.select().from(financialTransaction)).toEqual([]);
  });

  it("verifies gift card movements against the receipt and fills an exact line image", async () => {
    const s = await setup();
    const paid = {
      grandTotal: 0,
      giftCardApplied: 10,
      giftCardRefunds: [
        { reference: "credit-1", amount: 2, creditedAt: "2026-01-18" },
      ],
    };
    expect((await s.receipt(PAID, paid)).status).toBe(200);
    const q = repositoryQueries(s.db);
    const money = await q.select().from(financialTransaction);

    expect(
      await s.record(
        giftCard("spend-1", -10, "2026-01-16"),
        giftCard("credit-1", 2, "2026-01-18"),
      ),
    ).toEqual({ saved: 2, replayed: 0, held: 0 });
    expect(
      await s.record(
        giftCard("spend-1", -10, "2026-01-16"),
        // The whole tender is already claimed under another reference.
        giftCard("spend-2", -10, "2026-01-16"),
        giftCard("spend-3", -7, "2026-01-16"),
        // The same credit under a reference the receipt never printed.
        giftCard("credit-2", 2, "2026-01-18"),
        giftCard("credit-3", 3, "2026-01-18"),
        giftCard("credit-1", 3, "2026-01-18"),
        giftCard("spend-4", -10, "2026-01-01"),
      ),
    ).toEqual({ saved: 0, replayed: 1, held: 6 });
    expect(await s.stored()).toEqual([
      "credit-1: accepted",
      "credit-1: gift_card_mismatch",
      "credit-2: gift_card_ambiguous",
      "credit-3: gift_card_unverified",
      "spend-1: accepted",
      "spend-2: gift_card_ambiguous",
      "spend-3: gift_card_mismatch",
      "spend-4: gift_card_mismatch",
    ]);
    expect(await q.select().from(financialTransaction)).toEqual(money);

    // Two reads that each claim the whole tender cannot both be the spend.
    const second = "111-0000000-0000004";
    expect((await s.receipt(second, paid)).status).toBe(200);
    expect(
      await s.record(
        { ...giftCard("spend-5", -10, "2026-01-16"), orderId: second },
        { ...giftCard("spend-6", -10, "2026-01-16"), orderId: second },
      ),
    ).toEqual({ saved: 0, replayed: 0, held: 2 });

    // The receipt line links this product and carries no image of its own.
    const item = product({
      orderId: PAID,
      asin: "B000000002",
      imageUrl: IMAGE,
    });
    expect(await s.record(item)).toMatchObject({ saved: 1 });
    const detail = await readCapturedOrder(s.db, s.party.id, PAID);
    expect(detail?.receipt?.lines[0]).toMatchObject({ imageUrl: IMAGE });
    expect(detail?.pageEvidence).toHaveLength(3);
    // The candidate already holds gross, even when the balance due was zero.
    const returned = {
      kind: "return",
      orderId: PAID,
      reference: "return-1",
      status: "refunded",
      amount: 10,
    } as const;
    expect(await s.record(returned)).toMatchObject({ saved: 1 });
    expect(
      await s.record({ ...returned, reference: "return-2", amount: 10.01 }),
    ).toMatchObject({ held: 1 });
  });

  it("reports the pages a ready order still wants and drops them once read", async () => {
    const s = await setup();
    const gaps = async (returnStatus?: "started") =>
      (await (await s.card(PAID, ["B000000001"], returnStatus)).json()).gaps;
    // No receipt yet: the order is missing, not assessed.
    expect(await gaps()).toEqual([]);
    expect(
      (
        await s.receipt(PAID, {
          grandTotal: 0,
          giftCardApplied: 10,
          giftCardRefunds: [
            { reference: "credit-1", amount: 2, creditedAt: "2026-01-18" },
          ],
        })
      ).status,
    ).toBe(200);
    const wanted = {
      orderId: PAID,
      products: ["B000000001", "B000000002"],
      shipment: true,
      return: true,
      gift_card: true,
      // The test member has no gift card account, so the tender is held.
      review: true,
    };
    expect(await gaps("started")).toEqual([wanted]);

    expect(
      await s.record(
        product({
          orderId: PAID,
          imageUrl: IMAGE,
          brand: "Sample",
          model: "A",
        }),
        product({
          orderId: PAID,
          asin: "B000000002",
          imageUrl: IMAGE,
          brand: "Sample",
          model: "B",
        }),
        giftCard("spend-1", -10, "2026-01-16"),
        {
          kind: "shipment",
          orderId: PAID,
          tracking: "TBA000000000001",
          status: "in_transit",
        },
        {
          kind: "return",
          orderId: PAID,
          reference: "return-1",
          status: "started",
        },
      ),
    ).toMatchObject({ saved: 5 });
    // The refund credit is unread; transit and a started return are stale.
    expect(await gaps("started")).toEqual([{ ...wanted, products: [] }]);

    // Cubby tracks a package of this order's own Purchase from another source.
    const [booked] = await repositoryQueries(s.db).select().from(purchase);
    await insert(s.db, "shipment", {
      name: "Synthetic package",
      orderId: PAID,
      purchaseId: booked!.id,
    });
    expect(await gaps("started")).toMatchObject([{ shipment: true }]);
    expect(
      await s.record(
        {
          kind: "shipment",
          orderId: PAID,
          tracking: "TBA000000000001",
          status: "delivered",
        },
        giftCard("credit-1", 2, "2026-01-18"),
        {
          kind: "return",
          orderId: PAID,
          reference: "return-1",
          status: "refunded",
          amount: 10,
        },
      ),
    ).toMatchObject({ saved: 3 });
    expect(await gaps("started")).toEqual([
      {
        ...wanted,
        products: [],
        shipment: false,
        return: false,
        gift_card: false,
      },
    ]);
  });

  it("holds an order filed under another account and stops with the grant", async () => {
    const s = await setup();
    expect((await s.card(ORDER, ["B000000001"])).status).toBe(200);
    await insert(s.db, "purchase", {
      vendorId: s.vendor.id,
      vendorAccountId: s.foreign.id,
      orderId: ORDER,
      date: "2026-01-15",
    });
    expect(await s.record(product())).toEqual({
      saved: 0,
      replayed: 0,
      held: 1,
    });
    expect(await s.stored()).toEqual([]);
    expect(await revokeMemberGrant(s.db, ctx.actor.userId, s.grant.id)).toBe(
      true,
    );
    expect(await s.record(product())).toBe("grant_revoked");
  });

  it("lists only packages of the order's own Purchase", async () => {
    const s = await setup();
    expect((await s.receipt(ORDER)).status).toBe(200);
    const [observed] = await repositoryQueries(s.db)
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation);
    // The receipt settled to its own Purchase.
    const own = observed?.purchaseId;
    if (!own) throw new Error("Missing settled Purchase");
    const elsewhere = await insert(s.db, "vendor", { name: "Other retailer" });
    const unrelated = await insert(s.db, "purchase", {
      vendorId: elsewhere.id,
      orderId: ORDER,
      date: "2026-01-15",
    });
    const linked = await insert(s.db, "shipment", {
      name: "Synthetic package",
      orderId: ORDER,
      purchaseId: own,
    });
    await insert(s.db, "shipment", {
      name: "Unlinked package",
      orderId: ORDER,
    });
    await insert(s.db, "shipment", {
      name: "Other retailer package",
      orderId: ORDER,
      purchaseId: unrelated.id,
    });
    expect(
      (await readCapturedOrder(s.db, s.party.id, ORDER))?.shipments,
    ).toEqual([linked.shortcode]);

    // Without a settlement link, the same order number needs both vendor
    // and member proof. Losing that proof must hide the package again.
    const q = repositoryQueries(s.db);
    await q
      .update(sourceOrderObservation)
      .set({ purchaseId: null })
      .where(eq(sourceOrderObservation.purchaseId, own));
    expect(
      (await readCapturedOrder(s.db, s.party.id, ORDER))?.shipments,
    ).toEqual([linked.shortcode]);
    await q
      .update(purchase)
      .set({ vendorAccountId: s.foreign.id })
      .where(eq(purchase.id, own));
    expect(
      (await readCapturedOrder(s.db, s.party.id, ORDER))?.shipments,
    ).toEqual([]);
  });
});
