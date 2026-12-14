import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import { moneyToMinor } from "@cubby/shared";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";

import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import {
  insertMemberGrant,
  listMemberGrants,
  revokeMemberGrant,
} from "../repo/grants";
import { captureForDatabase } from "./capture-routes";

const SHOP_HOST = "shop.example.test";

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Member-bound capture", () => {
  const ctx = withTestDb();
  it("binds the key's member, replays once, refuses another member's order and a revoked key", async () => {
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
    const shop = await insert(db, "vendor", {
      name: "Synthetic shop",
      browserDomains: [SHOP_HOST],
    });
    const foreign = await insert(db, "vendorAccount", {
      ledgerPartyId: other.id,
      vendorId: shop.id,
    });
    const card = await insert(db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.id,
    });
    const member = { userId: actor.userId, ledgerPartyId: party.id };
    const token = mintCaptureToken();
    const grant = await insertMemberGrant(
      db,
      member,
      "Synthetic browser",
      await captureTokenHash(token),
    );
    const endpoint = captureForDatabase(db);
    const clip = (orderId: string, total = "10.00") =>
      endpoint.clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers: {
            Authorization: "CubbyCapture " + token,
            origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            destination: "order",
            pageUrl: `https://${SHOP_HOST}/orders/${orderId}`,
            title: `Order ${orderId}`,
            jsonLd: [
              {
                "@context": "https://schema.org",
                "@type": "Order",
                orderNumber: orderId,
                orderDate: "2026-01-15",
                paymentMethod: "https://schema.org/CreditCard",
                totalPaymentDue: { price: total, priceCurrency: "USD" },
                acceptedOffer: [
                  {
                    "@type": "Offer",
                    price: total,
                    itemOffered: {
                      "@type": "Product",
                      name: "Synthetic Widget",
                    },
                  },
                ],
              },
            ],
          }),
        }),
      });
    const observations = (orderId: string) =>
      repositoryQueries(db)
        .select({ party: sourceOrderObservation.ledgerPartyId })
        .from(sourceOrderObservation)
        .where(
          eq(
            sourceOrderObservation.sourceExternalKey,
            `clip:${SHOP_HOST}:${orderId}`,
          ),
        );
    await seedBankTransaction(db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(10),
      transactionDate: "2026-01-15",
      postedDate: "2026-01-15",
      merchant: "Synthetic shop",
    });

    // The key names a member, never an account: the clip opens the member's
    // own account at the store and files the order under it.
    const first = (await (await clip("SYN-0001")).json()) as BrowserClipOut;
    expect(first).toMatchObject({ entity: { kind: "purchase" } });
    const again = (await (await clip("SYN-0001")).json()) as BrowserClipOut;
    expect(again.entity?.shortcode).toBe(first.entity?.shortcode);
    expect(await observations("SYN-0001")).toEqual([{ party: party.id }]);
    expect((await listMemberGrants(db, actor.userId))[0]?.captureCount).toBe(1);

    // An order booked to another member's account at the store is refused,
    // not re-filed under this key's member.
    await insert(db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: foreign.id,
      orderId: "SYN-0005",
      date: "2026-01-15",
    });
    expect((await clip("SYN-0005")).status).toBe(409);
    expect(await observations("SYN-0005")).toEqual([]);

    expect(await revokeMemberGrant(db, actor.userId, grant.id)).toBe(true);
    expect((await clip("SYN-0006")).status).toBe(401);
    expect(await observations("SYN-0006")).toEqual([]);
  });
});
