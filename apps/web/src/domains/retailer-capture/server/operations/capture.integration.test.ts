import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, sourceOrderObservation } from "~/server/db/schema";

import {
  listMemberGrants,
  resolveBrowserInstance,
  revokeMemberGrant,
} from "../repo/grants";
import {
  BROWSER_INSTANCE_HEADER,
  isNativeBearerCaptureRequest,
  PINNED_CHROME_EXTENSION_ORIGIN,
} from "./capture-endpoint";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";
import { printedReceiptReader } from "./printed-receipt.fixtures";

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
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic browser" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");
    const grant = resolved.grant;
    // Each page prints its receipt, card payment amount included, as text;
    // the synthetic model reads it (a `paymentMethod` alone never pays).
    const printed = new Map<string, Record<string, unknown>>();
    const endpoint = bookingCaptureHandlers(
      db,
      { read: printedReceiptReader(printed) },
      {
        authenticateSession: async (req) => {
          if (isNativeBearerCaptureRequest(req)) {
            return req.headers.get("authorization") === "Bearer synthetic"
              ? { userId: actor.userId }
              : null;
          }
          return req.headers.get("cookie") === `session=${actor.userId}`
            ? { userId: actor.userId }
            : null;
        },
      },
    );
    const clip = (
      orderId: string,
      total = "10.00",
      browser: Record<string, string> = {
        cookie: `session=${actor.userId}`,
        origin: PINNED_CHROME_EXTENSION_ORIGIN,
      },
    ) => {
      const pageUrl = `https://${SHOP_HOST}/orders/${orderId}`;
      printed.set(pageUrl, {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: orderId,
        orderDate: "2026-01-15",
        totalPaymentDue: { price: total, priceCurrency: "USD" },
        acceptedOffer: [
          {
            "@type": "Offer",
            price: total,
            itemOffered: { "@type": "Product", name: "Synthetic Widget" },
          },
        ],
      });
      return endpoint.clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers: {
            [BROWSER_INSTANCE_HEADER]: installationId,
            "content-type": "application/json",
            ...browser,
          },
          body: JSON.stringify({
            destination: "order",
            pageUrl,
            title: `Order ${orderId}`,
            orderId,
            compactText: `Order ${orderId} Synthetic Widget Total $${total}`,
          }),
        }),
      });
    };
    const observations = (orderId: string) =>
      repositoryQueries(db)
        .select({
          party: sourceOrderObservation.ledgerPartyId,
          route: sourceOrderObservation.route,
        })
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

    // The key names a member, never an account: the clip's Run opens the
    // member's own account at the store and files the order under it.
    const first = (await (await clip("SYN-0001")).json()) as BrowserClipOut;
    expect(first).toMatchObject({
      entity: { kind: "purchase" },
      reviewReasons: [],
    });
    const history = await repositoryQueries(db)
      .select({
        source: auditLog.writeSource,
        channel: auditLog.channel,
        entity: auditLog.entityKind,
        user: auditLog.userId,
      })
      .from(auditLog)
      .where(eq(auditLog.writeSource, "pi_repair"));
    expect(history).toContainEqual({
      source: "pi_repair",
      channel: "mcp",
      entity: "vendorAccount",
      user: actor.userId,
    });
    const again = (await (await clip("SYN-0001")).json()) as BrowserClipOut;
    expect(again.entity?.shortcode).toBe(first.entity?.shortcode);
    const captured = { party: party.id, route: "browser_capture" };
    expect(await observations("SYN-0001")).toEqual([captured]);
    expect((await listMemberGrants(db, actor.userId))[0]?.captureCount).toBe(1);
    // Safari's extension sends its clips over the app's bearer token without cookies.
    expect(
      (
        await clip("SYN-0002", "11.00", {
          authorization: "Bearer invalid-synthetic",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await clip("SYN-0002", "11.00", {
          authorization: "Bearer synthetic",
        })
      ).status,
    ).toBe(200);
    expect(await observations("SYN-0002")).toEqual([captured]);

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
