import type {
  BrowserClipOut,
  BrowserCompanionConfig,
} from "@cubby/schemas/browser-companion";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/shared";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { browserCaptureCoordination } from "~/server/db/browser-companion-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, sourceOrderObservation } from "~/server/db/schema";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { updateThroughKernel } from "~/server/testing/entity-kernel";

import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import {
  accountPauseScope,
  claimNextTask,
  listHandoffs,
  readHeldClaim,
  resumeHandoff,
  settleClaim,
  type TaskCandidate,
} from "../repo/coordination";
import {
  insertMemberGrant,
  lockCapture,
  lookupGrant,
  resolveRetailerBinding,
  revokeMemberGrant,
} from "../repo/grants";
import { updateMemberSettings } from "../repo/settings";
import { captureForDatabase } from "./capture-routes";
import { findMissingOrders } from "./missing-orders";

const ORIGIN = "https://cubby.example.test";
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Browser Companion", () => {
  const ctx = withTestDb();

  async function setup() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const amazon = await insert(db, "vendor", {
      name: "Synthetic marketplace",
      website: "https://www.amazon.com",
    });
    const account = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: amazon.id,
    });
    const shop = await insert(db, "vendor", {
      name: "Synthetic shop",
      browserDomains: ["shop.example.test"],
    });
    const shopAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: shop.id,
    });
    const member = { userId: actor.userId, ledgerPartyId: party.id };
    const token = mintCaptureToken();
    const tokenHash = await captureTokenHash(token);
    const grant = await insertMemberGrant(
      db,
      member,
      "Synthetic laptop",
      tokenHash,
    );
    const endpoint = captureForDatabase(db);
    const headers = {
      authorization: `CubbyCapture ${token}`,
      origin: EXTENSION,
      "content-type": "application/json",
    };
    const getConfig = async (etag?: string) =>
      endpoint.config.GET({
        params: {},
        request: new Request(`${ORIGIN}/api/capture/config`, {
          headers: etag ? { ...headers, "if-none-match": etag } : headers,
        }),
      });
    const postJson = async (
      handler: {
        POST: (ctx: {
          request: Request;
          params: Record<never, never>;
        }) => Response | Promise<Response>;
      },
      path: string,
      body: unknown,
    ) =>
      handler.POST({
        params: {},
        request: new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      });
    return {
      db,
      actor,
      party,
      amazon,
      account,
      shop,
      shopAccount,
      member,
      grant,
      tokenHash,
      endpoint,
      getConfig,
      postJson,
    };
  }

  it("isolates members and stops a key revoked mid-capture", async () => {
    const t = await setup();
    const otherUser = testUserId("synthetic-browser-companion-other");
    await getDb(t.db).insert(user).values({
      id: otherUser,
      name: "Synthetic second member",
      email: "browser-companion-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const otherParty = await insert(t.db, "ledgerParty", {
      kind: "member",
      userId: otherUser,
      name: "Synthetic second member",
    });
    const otherAccount = await insert(t.db, "vendorAccount", {
      ledgerPartyId: otherParty.id,
      vendorId: t.amazon.id,
    });

    const config = (await (
      await t.getConfig()
    ).json()) as BrowserCompanionConfig;
    const listed = config.vendorAccounts.map((row) => row.vendorAccountId);
    expect(listed).toEqual(
      expect.arrayContaining([t.account.shortcode, t.shopAccount.shortcode]),
    );
    expect(listed).not.toContain(otherAccount.shortcode);
    // Another member cannot revoke this member's key.
    expect(await revokeMemberGrant(t.db, otherUser, t.grant.id)).toBe(false);

    // The key was live when the request was authenticated, then revoked
    // before the capture took its locks: nothing is written.
    expect((await lookupGrant(t.db, t.tokenHash)).kind).toBe("active");
    const binding = await resolveRetailerBinding(t.db, t.member, "amazon");
    if (!binding || binding === "ambiguous") throw new Error("Missing binding");
    expect(await revokeMemberGrant(t.db, t.actor.userId, t.grant.id)).toBe(
      true,
    );
    expect(
      await withMoneyLock(t.db, (tx) =>
        lockCapture(tx, binding, binding, ["synthetic-order"], t.grant.id),
      ),
    ).toBe("grant_revoked");
    expect((await t.getConfig()).status).toBe(401);
  });

  it("serves config with an ETag and resolves account overrides by inheritance", async () => {
    const t = await setup();
    const first = await t.getConfig();
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag")!;
    expect(first.headers.get("access-control-expose-headers")).toBe("ETag");
    expect((await t.getConfig(etag)).status).toBe(304);

    const policyOf = (config: BrowserCompanionConfig) =>
      config.vendorAccounts.find(
        (row) => row.vendorAccountId === t.account.shortcode,
      )!;
    expect(
      policyOf((await first.json()) as BrowserCompanionConfig).backgroundFetch,
    ).toMatchObject({ mode: "inherit", value: true, canReset: false });

    await updateThroughKernel(
      t.db,
      t.actor,
      "vendorAccount",
      t.account.shortcode,
      {
        browserBackgroundFetchOverride: false,
      },
    );
    const overridden = await t.getConfig(etag);
    expect(overridden.status).toBe(200);
    const nextEtag = overridden.headers.get("etag")!;
    expect(nextEtag).not.toBe(etag);
    expect(
      policyOf((await overridden.json()) as BrowserCompanionConfig)
        .backgroundFetch,
    ).toMatchObject({
      mode: "explicit",
      value: false,
      fallbackValue: true,
      canReset: true,
    });

    await updateMemberSettings(t.db, t.member, { backgroundOrderFetch: false });
    await updateThroughKernel(
      t.db,
      t.actor,
      "vendorAccount",
      t.account.shortcode,
      {
        browserBackgroundFetchOverride: null,
      },
    );
    const reset = (await (
      await t.getConfig()
    ).json()) as BrowserCompanionConfig;
    expect(policyOf(reset).backgroundFetch).toMatchObject({
      mode: "inherit",
      value: false,
      fallbackValue: false,
    });
    expect(reset.settings.backgroundOrderFetch).toBe(false);
  });

  it("expires claims, holds the daily cap and announces a sign-in hold once", async () => {
    const t = await setup();
    const second = await insertMemberGrant(
      t.db,
      t.member,
      "Synthetic desktop",
      await captureTokenHash(mintCaptureToken()),
    );
    const candidate = (n: number): TaskCandidate => ({
      kind: "order_detail",
      targetEntityId: `00000000-0000-4000-8000-00000000010${n}`,
      targetKey: `synthetic-order-${n}`,
      targetShortcode: `PUR-SYN${n}`,
      url: `https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-000000${n}`,
      vendorAccountId: parseEntityId("vendorAccount", t.account.id),
      pauseScopeKey: accountPauseScope(t.account.id),
    });
    const candidates = [candidate(1), candidate(2)];
    const now = new Date("2026-03-01T12:00:00Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const claim = (grantId: string, when: Date, cap = 50) =>
      withTransactionDatabase(t.db, (tx) =>
        claimNextTask(tx, t.member, grantId, candidates, cap, when),
      );

    const a = await claim(t.grant.id, now);
    const b = await claim(second.id, now);
    expect(a.kind === "claimed" && a.candidate.targetKey).toBe(
      "synthetic-order-1",
    );
    // Another browser never takes a target this one holds.
    expect(b.kind === "claimed" && b.candidate.targetKey).toBe(
      "synthetic-order-2",
    );
    expect((await claim(second.id, at(1))).kind).toBe("no_gaps");
    // An abandoned claim expires and the target is issued again.
    const reissued = await claim(second.id, at(6));
    expect(reissued.kind === "claimed" && reissued.candidate.targetKey).toBe(
      "synthetic-order-1",
    );
    expect(reissued.claimsToday).toBe(2);
    if (b.kind !== "claimed" || reissued.kind !== "claimed")
      throw new Error("expected claims");
    // The first browser no longer holds its expired claim.
    expect(
      await withTransactionDatabase(t.db, (tx) =>
        readHeldClaim(tx, t.member, t.grant.id, reissued.row.id, at(6)),
      ),
    ).toBeNull();

    const report = (grantId: string, rowId: string, when: Date) =>
      withTransactionDatabase(t.db, async (tx) => {
        const row = await readHeldClaim(tx, t.member, grantId, rowId, when);
        if (!row) throw new Error("claim not held");
        return settleClaim(
          tx,
          t.member,
          row,
          { outcome: "needs_human", reason: "login_required" },
          true,
          when,
        );
      });
    expect((await report(second.id, b.row.id, at(2))).status).toBe(
      "needs_human",
    );
    expect((await report(second.id, reissued.row.id, at(7))).status).toBe(
      "needs_human",
    );
    const held = await repositoryQueries(t.db)
      .select({ notifiedAt: browserCaptureCoordination.notifiedAt })
      .from(browserCaptureCoordination)
      .where(
        and(
          eq(browserCaptureCoordination.ledgerPartyId, t.party.id),
          eq(browserCaptureCoordination.status, "needs_human"),
        ),
      );
    expect(held).toHaveLength(2);
    expect(held.filter((row) => row.notifiedAt !== null)).toHaveLength(1);

    // The account waits on the member: no claims, one handoff to resume.
    expect((await claim(t.grant.id, at(8))).kind).toBe("paused");
    const handoffs = await listHandoffs(t.db, t.member);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({
      vendorAccountId: t.account.shortcode,
      reason: "login_required",
    });
    expect(handoffs[0]!.resumeUrl?.startsWith("https://")).toBe(true);
    expect(await resumeHandoff(t.db, t.member, handoffs[0]!.id)).toBe(true);
    expect(await listHandoffs(t.db, t.member)).toEqual([]);
    // Three page loads were issued today, the re-issued target included: a
    // cap of three stops the runner.
    expect((await claim(t.grant.id, at(9), 3)).kind).toBe("daily_cap");
    expect((await claim(t.grant.id, at(9), 4)).kind).toBe("claimed");
  });

  it("names only the visible orders Cubby lacks", async () => {
    const t = await setup();
    const capturedId = "111-0000000-0000001";
    const captured = await t.postJson(
      t.endpoint.retailer,
      "/api/capture/retailer",
      {
        version: 1,
        client: "chrome_extension",
        order: {
          retailer: "amazon",
          orderId: capturedId,
          pageUrl: `https://www.amazon.com/gp/your-account/order-details?orderID=${capturedId}`,
          orderedAt: "2026-01-15",
          currency: "USD",
          grandTotal: 10,
          lines: [{ title: "Synthetic Widget", quantity: 1, amount: 10 }],
          extractorVersion: "amazon-1",
        },
      },
    );
    expect(captured.status).toBe(200);
    expect(await captured.json()).toMatchObject({
      status: "ingested",
      purchaseShortcode: expect.stringMatching(/^PUR-/u),
    });
    const missingId = "111-0000000-0000009";
    const out = await findMissingOrders(t.db, t.member, {
      vendorDomain: "www.amazon.com",
      orderIds: [capturedId, missingId, "not-an-order"],
    });
    expect(out.missingOrders).toEqual([
      {
        orderId: missingId,
        reason: "not_captured",
        detailUrl: `https://www.amazon.com/gp/your-account/order-details?orderID=${missingId}`,
      },
    ]);
    const viaRoute = await t.postJson(
      t.endpoint.missingOrders,
      "/api/capture/missing-orders",
      { vendorDomain: "unknown.example.test", orderIds: [missingId] },
    );
    expect(await viaRoute.json()).toEqual({ missingOrders: [] });
  });

  it("settles a corroborated clipped order and holds an unbalanced one for review", async () => {
    const t = await setup();
    // The member's own posted card charge at the shop corroborates the read.
    const card = await insert(t.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: t.party.id,
    });
    await seedBankTransaction(t.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(10),
      transactionDate: "2026-02-01",
      postedDate: "2026-02-01",
      merchant: "Synthetic shop",
    });
    const clip = (orderId: string, total: string) =>
      t.postJson(t.endpoint.clip, "/api/capture/clip", {
        destination: "auto",
        pageUrl: `https://shop.example.test/orders/${orderId}`,
        title: `Order ${orderId}`,
        jsonLd: [
          {
            "@context": "https://schema.org",
            "@type": "Order",
            orderNumber: orderId,
            orderDate: "2026-02-01",
            seller: { "@type": "Organization", name: "Synthetic shop" },
            paymentMethod: "https://schema.org/CreditCard",
            totalPaymentDue: { price: total, priceCurrency: "USD" },
            acceptedOffer: [
              {
                "@type": "Offer",
                price: "10.00",
                itemOffered: { "@type": "Product", name: "Synthetic gadget" },
              },
            ],
          },
        ],
      });

    const clean = await clip("SYN-1001", "10.00");
    expect(clean.status).toBe(200);
    const settled = (await clean.json()) as BrowserClipOut;
    expect(settled).toMatchObject({
      destination: "order",
      entity: { kind: "purchase" },
      reviewReasons: [],
    });
    expect(["itemized", "settled"]).toContain(settled.stage);
    expect(
      await repositoryQueries(t.db)
        .select({ vendorId: purchase.vendorId })
        .from(purchase)
        .where(eq(purchase.orderId, "SYN-1001")),
    ).toEqual([{ vendorId: t.shop.id }]);

    const unbalanced = await clip("SYN-1002", "99.00");
    const held = (await unbalanced.json()) as BrowserClipOut;
    expect(held).toMatchObject({ stage: "needs_review", entity: null });
    expect(held.reviewReasons).toContain("sum_mismatch");
    expect(
      await repositoryQueries(t.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.orderId, "SYN-1002")),
    ).toEqual([]);
    const [observation] = await repositoryQueries(t.db)
      .select({ extraction: sourceOrderObservation.extraction })
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          "clip:shop.example.test:SYN-1002",
        ),
      );
    expect(observation?.extraction).toMatchObject({
      status: "needs_review",
      browserReviewHold: expect.anything(),
    });

    const denied = await t.postJson(t.endpoint.clip, "/api/capture/clip", {
      destination: "product",
      pageUrl: "https://www.chase.com/account",
      title: "Synthetic bank page",
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBe(EXTENSION);
  });
});
