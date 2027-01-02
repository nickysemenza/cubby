import type {
  BrowserClipOut,
  BrowserCompanionConfig,
} from "@cubby/schemas/browser-companion";
import { buildActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, sourceOrderObservation } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  GRANT_LAST_SEEN_THROTTLE_MS,
  lockCapture,
  memberAccounts,
  resolveBrowserInstance,
  revokeMemberGrant,
  toBinding,
  touchGrant,
} from "../repo/grants";
import { setRepairWritesSwitch } from "../repo/itemization-switch";
import { BROWSER_INSTANCE_HEADER } from "./capture-endpoint";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";
import { printedReceiptReader } from "./printed-receipt.fixtures";

const ORIGIN = "https://cubby.example.test";
const EXTENSION = PINNED_CHROME_EXTENSION_ORIGIN;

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
    const market = await insert(db, "vendor", {
      name: "Synthetic marketplace",
      website: "https://www.market.example.test",
    });
    const account = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: market.id,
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
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic laptop" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");
    const grant = resolved.grant;
    const printed = new Map<string, Record<string, unknown>>();
    const endpoint = bookingCaptureHandlers(
      db,
      { read: printedReceiptReader(printed) },
      {
        authenticateSession: async (req) =>
          req.headers.get("cookie") === `session=${actor.userId}`
            ? { userId: actor.userId }
            : null,
      },
    );
    const headers = {
      cookie: `session=${actor.userId}`,
      [BROWSER_INSTANCE_HEADER]: installationId,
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
    // The page prints its receipt, card payment amount included, as text;
    // the synthetic model reads it (a `paymentMethod` alone never pays).
    const clip = (
      orderId: string,
      total: string,
      trigger: "manual" | "passive" = "manual",
    ) => {
      const pageUrl = `https://shop.example.test/orders/${orderId}`;
      printed.set(pageUrl, {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: orderId,
        orderDate: "2026-02-01",
        seller: { "@type": "Organization", name: "Synthetic shop" },
        totalPaymentDue: { price: total, priceCurrency: "USD" },
        acceptedOffer: [
          {
            "@type": "Offer",
            price: "10.00",
            itemOffered: { "@type": "Product", name: "Synthetic gadget" },
          },
        ],
      });
      return postJson(endpoint.clip, "/api/capture/clip", {
        destination: "order",
        trigger,
        pageUrl,
        title: `Order ${orderId}`,
        orderId,
        compactText: `Order ${orderId} Synthetic gadget $10.00 Total $${total}`,
      });
    };
    return {
      db,
      actor,
      party,
      market,
      account,
      shop,
      shopAccount,
      member,
      grant,
      installationId,
      printed,
      endpoint,
      getConfig,
      clip,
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
      vendorId: t.market.id,
    });

    const config = (await (
      await t.getConfig()
    ).json()) as BrowserCompanionConfig;
    expect(config.member.name).toBe("Synthetic member");
    expect(config.grant.id).toBe(t.grant.id);
    // Another member cannot revoke this member's key.
    expect(await revokeMemberGrant(t.db, otherUser, t.grant.id)).toBe(false);
    // Another member's accounts are never returned for this member.
    expect(
      (await memberAccounts(t.db, t.member)).map(
        (accountRow) => accountRow.vendorAccountShortcode,
      ),
    ).not.toContain(otherAccount.shortcode);

    // The browser instance was live when the request was authenticated, then
    // disabled before the capture took its locks: nothing is written.
    expect(
      (await resolveBrowserInstance(t.db, t.actor.userId, t.installationId))
        .kind,
    ).toBe("active");
    const [row] = await memberAccounts(t.db, t.member, {
      vendorIds: [t.market.id],
    });
    if (!row) throw new Error("Missing account");
    const binding = toBinding(t.member, row);
    expect(await revokeMemberGrant(t.db, t.actor.userId, t.grant.id)).toBe(
      true,
    );
    expect(
      await withMoneyLock(t.db, (tx) =>
        lockCapture(tx, binding, ["synthetic-order"], t.grant.id),
      ),
    ).toBe("grant_revoked");
    expect((await t.getConfig()).status).toBe(401);
  });

  it("serves config with an ETag and knownIndex", async () => {
    const t = await setup();
    const first = await t.getConfig();
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag")!;
    expect(first.headers.get("access-control-expose-headers")).toBe("ETag");
    expect((await t.getConfig(etag)).status).toBe(304);
    const firstBody = (await first.json()) as BrowserCompanionConfig;
    expect(firstBody.version).toBe(2);
    expect(Array.isArray(firstBody.knownIndex.hashes)).toBe(true);
  });

  // Capture asks for its settings before it reads a receipt, not again before it
  // sends one, so the refusal has to be here.
  it("refuses an automatic order save from a browser disabled since it read the page", async () => {
    const t = await setup();
    const stored = async () =>
      (
        await repositoryQueries(t.db)
          .select({ key: sourceOrderObservation.sourceExternalKey })
          .from(sourceOrderObservation)
      ).map((row) => row.key);

    expect((await t.clip("SYN-3001", "10.00", "passive")).status).toBe(200);
    const before = await stored();
    expect(before).toEqual(["clip:shop.example.test:SYN-3001"]);

    await revokeMemberGrant(t.db, t.actor.userId, t.grant.id);
    const refused = await t.clip("SYN-3002", "10.00", "passive");
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: "grant_revoked" });
    expect(await stored()).toEqual(before);
    expect(
      await repositoryQueries(t.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.orderId, "SYN-3002")),
    ).toEqual([]);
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
    const clean = await t.clip("SYN-1001", "10.00");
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

    const unbalanced = await t.clip("SYN-1002", "99.00");
    const refused = (await unbalanced.json()) as BrowserClipOut;
    // The Run's claim has to add up before any reader is asked, so the Run keeps
    // nothing. The matcher itself holds such an order.
    expect(refused).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["claim_mismatch"],
    });
    const read = await printedReceiptReader(t.printed)({
      pageUrl: "https://shop.example.test/orders/SYN-1002",
    });
    const held = await t.endpoint.match(refused.runShortcode, read!);
    expect(held).toMatchObject({ kind: "held", purchaseId: null });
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
  });
});

// Cubby web and the Mac app manage the companion through operations; every
// write needs the member directly, never a Run or an Agent.
describe("Browser Companion operations", () => {
  const ctx = withTestDb();

  async function memberRequest() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic operations member",
    });
    const headers = new Headers({
      origin: "https://cubby.example.test",
      "x-forwarded-host": "attacker.example.test",
    });
    const request = {
      headers,
      signal: new AbortController().signal,
      principal: {
        ...systemPrincipal(
          requireActor(
            createTestRequestContext(db, {
              auth: { userId: actor.userId },
              headers,
            }),
          ),
        ),
        channel: "browser" as const,
        credential: "cookie" as const,
      },
    };
    const runId = await ensureRun(db, actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    const delegated = (actorContext: ReturnType<typeof buildActorContext>) => ({
      ...request,
      principal: {
        ...request.principal,
        context: { ...request.principal.context, actorContext },
      },
    });
    return {
      party,
      request,
      asRun: delegated(buildActorContext(actor.userId, "mcp", { runId })),
      asAgent: delegated(
        buildActorContext(actor.userId, "mcp", { agentId: "synthetic-agent" }),
      ),
    };
  }

  it("lists and disables browser instances for the member only", async () => {
    const { request, asRun, asAgent } = await memberRequest();
    const overview = await loadOperationHandler("browserCompanion.overview");
    const revoke = await loadOperationHandler("browserCompanion.revokeGrant");

    const refused = {
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    };
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      ctx.db,
      ctx.actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic studio Chrome" },
    );
    if (resolved.kind !== "active")
      throw new Error("Could not auto-register browser instance");
    const issued = { grant: resolved.grant };
    expect(issued.grant.deviceLabel).toBe("Synthetic studio Chrome");

    const read = await overview({ data: undefined, request });
    expect(read).toMatchObject({
      ok: true,
      data: {
        grants: [{ id: issued.grant.id, revokedAt: null }],
      },
    });

    const grantId = { grantId: issued.grant.id };
    for (const other of [asRun, asAgent])
      expect(await revoke({ data: grantId, request: other })).toMatchObject(
        refused,
      );
    expect(await revoke({ data: grantId, request })).toMatchObject({
      ok: true,
      data: { revoked: true },
    });
    expect(await revoke({ data: grantId, request })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", reason: "BROWSER_GRANT_NOT_FOUND" },
    });
  });

  it("refuses an unknown held receipt as not found, and a Run outright", async () => {
    const { request, asRun } = await memberRequest();
    const release = await loadOperationHandler("work.releaseHeldReceipt");
    const unknown = "00000000-0000-4000-8000-0000000000ee";

    expect(
      await release({ data: { observationId: unknown }, request }),
    ).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", reason: "HELD_RECEIPT_NOT_FOUND" },
    });
    expect(
      await release({ data: { observationId: unknown }, request: asRun }),
    ).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });
    expect(
      await release({ data: { observationId: "not-a-uuid" }, request }),
    ).toMatchObject({ ok: false });
  });

  it("throttles touchGrant in Postgres for stale, null, fresh and revoked grants and preserves unattended hint on autoRegister", async () => {
    const { party } = await memberRequest();
    await setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      party.id,
    );
    const resolved = await resolveBrowserInstance(
      ctx.db,
      ctx.actor.userId,
      crypto.randomUUID(),
      { autoRegister: true, deviceLabel: "Synthetic Chrome" },
    );
    if (resolved.kind !== "active") throw new Error("Expected active grant");
    expect(resolved.unattended).toBe(true);

    const q = repositoryQueries(ctx.db);
    const readLastSeen = async () =>
      (
        await q
          .select({ lastSeenAt: browserCompanionGrant.lastSeenAt })
          .from(browserCompanionGrant)
          .where(eq(browserCompanionGrant.id, resolved.grant.id))
      )[0]?.lastSeenAt ?? null;

    // Fresh grant is skipped by Postgres predicate.
    const freshAt = await readLastSeen();
    expect(await touchGrant(ctx.db, resolved.grant.id)).toBe(false);
    expect(await readLastSeen()).toEqual(freshAt);

    // Null lastSeenAt updates.
    await q
      .update(browserCompanionGrant)
      .set({ lastSeenAt: null })
      .where(eq(browserCompanionGrant.id, resolved.grant.id));
    expect(await touchGrant(ctx.db, resolved.grant.id)).toBe(true);
    expect(await readLastSeen()).toBeInstanceOf(Date);

    // Stale lastSeenAt updates.
    const staleAt = new Date(Date.now() - GRANT_LAST_SEEN_THROTTLE_MS - 60_000);
    await q
      .update(browserCompanionGrant)
      .set({ lastSeenAt: staleAt })
      .where(eq(browserCompanionGrant.id, resolved.grant.id));
    expect(await touchGrant(ctx.db, resolved.grant.id)).toBe(true);
    expect((await readLastSeen())!.getTime()).toBeGreaterThan(
      staleAt.getTime(),
    );

    // Revoked stale grant does not update.
    await q
      .update(browserCompanionGrant)
      .set({ lastSeenAt: staleAt, revokedAt: new Date() })
      .where(eq(browserCompanionGrant.id, resolved.grant.id));
    expect(await touchGrant(ctx.db, resolved.grant.id)).toBe(false);
    expect(await readLastSeen()).toEqual(staleAt);
  });
});
