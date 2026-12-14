import type {
  BrowserClipOut,
  BrowserCompanionConfig,
} from "@cubby/schemas/browser-companion";
import { buildActorContext } from "@cubby/schemas/context";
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
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { updateThroughKernel } from "~/server/testing/entity-kernel";
import { createTestRequestContext } from "~/server/testing/request-context";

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
  memberAccounts,
  revokeMemberGrant,
  toBinding,
} from "../repo/grants";
import { updateMemberSettings } from "../repo/settings";
import { createCaptureHandlers } from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { printedReceiptReader } from "./printed-receipt.fixtures";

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
    const token = mintCaptureToken();
    const tokenHash = await captureTokenHash(token);
    const grant = await insertMemberGrant(
      db,
      member,
      "Synthetic laptop",
      tokenHash,
    );
    const printed = new Map<string, Record<string, unknown>>();
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(db, {
        extractOrder: printedReceiptReader(printed),
      }),
    );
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
      market,
      account,
      shop,
      shopAccount,
      member,
      grant,
      tokenHash,
      printed,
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
      vendorId: t.market.id,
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

  it("serves config with an ETag and resolves account overrides by inheritance", async () => {
    const t = await setup();
    // A new member approves no store until they choose one.
    await updateMemberSettings(t.db, t.member, {
      approvedDomains: ["market.example.test"],
    });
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
      url: `https://www.market.example.test/orders/SYN-000${n}`,
      vendorAccountId: parseEntityId("vendorAccount", t.account.id),
      pauseScopeKey: accountPauseScope(t.account.id),
      expectedHost: "www.market.example.test",
      expectedOrderId: `SYN-000${n}`,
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
    // The page prints its receipt, card payment amount included, as text;
    // the synthetic model reads it (a `paymentMethod` alone never pays).
    const clip = (orderId: string, total: string) => {
      const pageUrl = `https://shop.example.test/orders/${orderId}`;
      t.printed.set(pageUrl, {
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
      return t.postJson(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        pageUrl,
        title: `Order ${orderId}`,
        orderId,
        compactText: `Order ${orderId} Synthetic gadget $10.00 Total $${total}`,
      });
    };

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

    await updateMemberSettings(t.db, t.member, {
      deniedDomains: ["blocked.example.test"],
    });
    const denied = await t.postJson(t.endpoint.clip, "/api/capture/clip", {
      destination: "product",
      pageUrl: "https://www.blocked.example.test/account",
      title: "Synthetic blocked page",
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBe(EXTENSION);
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

  it("issues, lists and revokes keys and writes defaults for the member only", async () => {
    const { request, asRun, asAgent } = await memberRequest();
    const overview = await loadOperationHandler("browserCompanion.overview");
    const create = await loadOperationHandler("browserCompanion.createGrant");
    const revoke = await loadOperationHandler("browserCompanion.revokeGrant");
    const update = await loadOperationHandler(
      "browserCompanion.updateSettings",
    );

    const refused = {
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    };
    const label = { deviceLabel: "Synthetic studio Chrome" };
    expect(await create({ data: label, request: asRun })).toMatchObject(
      refused,
    );
    expect(await create({ data: label, request: asAgent })).toMatchObject(
      refused,
    );
    expect(
      await update({
        data: { quietOrderListBackfill: true },
        request: asRun,
      }),
    ).toMatchObject(refused);

    const keyedHeaders = new Headers(request.headers);
    keyedHeaders.set("idempotency-key", "synthetic-create-grant-key");
    const created = await create({
      data: label,
      request: {
        ...request,
        headers: keyedHeaders,
        principal: {
          ...request.principal,
          context: { ...request.principal.context, headers: keyedHeaders },
        },
      },
    });
    if (!created.ok) throw new Error("Member could not issue a key");
    const issued = created.data as {
      grant: { id: string; deviceLabel: string };
      connectionCode: string;
    };
    expect(issued.grant.deviceLabel).toBe("Synthetic studio Chrome");
    // The code points the extension at the server-established origin, never a
    // spoofed x-forwarded-host, and never persists plaintext codes in the
    // replay ledger even when Idempotency-Key is sent.
    const [, encodedOrigin] = issued.connectionCode.split(".");
    expect(Buffer.from(encodedOrigin!, "base64url").toString()).toBe(
      "https://cubby.example.test",
    );
    const { runOperation } = await import("~/server/db/schema");
    const replayRows = await repositoryQueries(ctx.db)
      .select({ id: runOperation.id })
      .from(runOperation)
      .where(eq(runOperation.operationId, "synthetic-create-grant-key"));
    expect(replayRows).toEqual([]);

    const updated = await update({
      data: { quietOrderListBackfill: true, backgroundDailyCap: 7 },
      request,
    });
    expect(updated).toMatchObject({
      ok: true,
      data: { quietOrderListBackfill: true, backgroundDailyCap: 7 },
    });

    const read = await overview({ data: undefined, request });
    expect(read).toMatchObject({
      ok: true,
      data: {
        settings: { quietOrderListBackfill: true, backgroundDailyCap: 7 },
        grants: [{ id: issued.grant.id, revokedAt: null }],
        handoffs: [],
      },
    });

    const grantId = { grantId: issued.grant.id };
    expect(await revoke({ data: grantId, request: asAgent })).toMatchObject(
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

  it("refuses an unknown handoff or held receipt as not found, and a Run outright", async () => {
    const { request, asRun } = await memberRequest();
    const list = await loadOperationHandler("browserCompanion.listHandoffs");
    const resume = await loadOperationHandler("browserCompanion.resumeHandoff");
    const release = await loadOperationHandler("work.releaseHeldReceipt");
    const unknown = "00000000-0000-4000-8000-0000000000ee";

    expect(await list({ data: undefined, request })).toMatchObject({
      ok: true,
      data: { handoffs: [] },
    });
    expect(
      await resume({ data: { coordinationId: unknown }, request }),
    ).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", reason: "BROWSER_HANDOFF_NOT_FOUND" },
    });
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
});
