import {
  BROWSER_EVIDENCE_LEASE_MS,
  browserEvidenceDestination,
  browserEvidenceRunInput,
  type BrowserEvidenceRequest,
} from "@cubby/schemas/browser-repair";
import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { settleMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { readRun } from "~/domains/run/server/repo/run";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import {
  listTrackingSiteConfig,
  listTrackingSites,
} from "~/domains/shipment/server/repo/browser-carrier-target";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  admissionClockOffset,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { account as connectedAccount } from "~/server/db/auth.schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  aiUsage,
  email,
  expense,
  purchase,
  run,
  shipment,
  vendor as vendorTable,
} from "~/server/db/schema";

import {
  expireBrowserEvidenceApprovals,
  handleBrowserEvidence,
} from "./browser-evidence";
import {
  GrantFenceError,
  resolveBrowserInstance,
  revokeMemberGrant,
} from "./grants";

const at = (iso: string) => new Date(Date.parse(iso) - admissionClockOffset());
const version = 1;
const UPS_ORIGIN = "https://www.ups.com";
const UPS_TEMPLATE = "https://www.ups.com/track?tracknum={trackingNumber}";
const USPS_ORIGIN = "https://tools.usps.com";
const USPS_TEMPLATE =
  "https://tools.usps.com/go/TrackConfirmAction?tLabels={trackingNumber}";

describe("browser evidence acquisition", () => {
  const ctx = withTestDb();

  async function setup(domain = "store.example") {
    const { db, actor } = ctx;
    const now = at("2026-12-15T18:00:00Z"); // 10am Pacific
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Browser Member",
    });
    const vendor = await insert(db, "vendor", {
      name: "Fixture retailer",
      browserDomains: [domain],
      orderEmailSenders: ["orders@shop.example"],
    });
    const account = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
    });
    async function browser() {
      const instance = await resolveBrowserInstance(
        db,
        actor.userId,
        crypto.randomUUID(),
        { autoRegister: true },
      );
      if (instance.kind !== "active")
        throw new Error("Fixture browser registration failed");
      return {
        grantId: instance.grant.id,
        deviceLabel: instance.grant.deviceLabel,
        member: instance.member,
        memberName: instance.memberName,
      };
    }
    const primary = await browser();
    const other = await browser();
    const historyProfile = async (
      origin = `https://${domain}`,
      historyUrl = `https://${domain}/orders`,
      seed = "fixture-buyer",
    ) => ({
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: await sha256Hex(`${domain}:${seed}`),
      history: {
        origin,
        key: await sha256Hex(historyUrl),
      },
    });
    const send = (
      request: BrowserEvidenceRequest,
      time = now,
      parcelReview = false,
    ) => handleBrowserEvidence(db, primary, request, time, parcelReview);
    return {
      db,
      actor,
      party,
      vendor,
      account,
      primary,
      now,
      other,
      historyProfile,
      send,
    };
  }

  async function missingOrder(domain = "store.example") {
    const base = await setup(domain);
    const { db, actor, party, send, historyProfile } = base;
    const q = repositoryQueries(db);
    const orderId = "ORD-2026-1001";
    const mail = await retainedMailFixture(db, {
      ledgerPartyId: party.id,
      sender: "orders@shop.example",
      messageId: "missing-order",
      checksum: "a".repeat(64),
      receivedAt: new Date(),
      subject: `Shipped order ${orderId}`,
      bodyText: `Your order ${orderId} shipped.`,
    });
    if (!mail) throw new Error("Fixture mail missing");
    await q.insert(connectedAccount).values({
      id: crypto.randomUUID(),
      accountId: mail.mailboxId,
      providerId: "google",
      userId: actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(db, { mailboxId: mail.mailboxId, enabled: true });
    await q
      .update(email)
      .set({
        executionPolicy: "import",
        searchOrigin: "discovery",
        mailKeysChecksum: mail.rawChecksum,
        orderKeys: [orderId],
      })
      .where(eq(email.orderMailId, mail.id));
    const [holder] = await admitMailImport(db, {
      ledgerPartyId: party.id,
      userId: actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!holder) throw new Error("Fixture import missing");
    const profile = await historyProfile();
    const request: BrowserEvidenceRequest = {
      action: "claim",
      version,
      histories: [profile],
    };
    expect(await send(request)).toMatchObject({ claim: null });
    await settleMail(db, {
      mail,
      importRunId: holder.row.id,
      status: "unsettled",
      detail: "Waiting for the original order.",
      judgment: {
        kind: "unresolved",
        reason: "Waiting for the original order.",
        category: "source_held",
      },
    });
    await q
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, holder.row.id));
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: null,
    });
    return { ...base, q, mail, orderId, profile, request };
  }

  function parcelFixture(
    db: ReturnType<typeof withTestDb>["db"],
    buy: { shortcode: string },
    carrier: { shortcode: string; name: string },
  ) {
    return (
      numbers: string[],
      delivered = false,
      day = shiftPlainDate(householdLocalDate(), -1),
    ) =>
      recordShipmentEvidence(
        db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/package",
            externalKey: delivered ? "closed" : "parcel-" + numbers[0],
            capturedAt: day + "T18:00:00Z",
            content: "Synthetic parcels " + numbers.join(", "),
          },
          purchaseId: parseShortcodeFor("purchase", buy.shortcode),
          shipments: numbers.map((number) => ({
            shipmentId: null,
            sourceShipmentKey: number,
            distinctPackageEvidence: null,
            carrierId: parseShortcodeFor("vendor", carrier.shortcode),
            carrierName: carrier.name,
            trackingNumber: number,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "scan",
                kind: delivered
                  ? ("delivered" as const)
                  : ("carrier_possession" as const),
                timeBasis: "stated_event",
                time: { kind: "instant", value: day + "T17:00:00Z" },
                rawStatus: "Synthetic pickup",
                location: null,
                carrierId: null,
                carrierName: carrier.name,
                trackingNumber: number,
              },
            ],
          })),
        },
        ctx.actor,
      );
  }

  it("checks only the selected enrollment and verifies continuation", async () => {
    const {
      db,
      vendor,
      account,
      historyProfile,
      send: dispatch,
    } = await setup();
    const midnight = at("2026-12-16T08:00:00Z");
    const send = (request: BrowserEvidenceRequest) =>
      dispatch(request, midnight);
    const profile = await historyProfile();
    const request = {
      action: "claim",
      version,
      checkHistory: profile,
    } as const;
    expect(await send(request)).toMatchObject({ claim: null });
    await insert(db, "purchase", {
      displayLabel: "Synthetic supplies",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: "SO-4567",
    });
    const first = await send(request);
    expect(first).toMatchObject({
      claim: {
        automatic: true,
        target: { ...profile, orderNumber: "SO-4567", page: 1 },
      },
    });
    if (first.action !== "claim" || !first.claim)
      throw new Error("Missing enrolled Run");
    const { run: code, lease } = first.claim;
    expect(
      await send({ action: "check", version, run: code, lease }),
    ).toMatchObject({
      accepted: true,
    });
    expect(
      await send({
        action: "report",
        version,
        run: code,
        lease,
        result: {
          kind: "missing_order",
          accountIdentityDigest: profile.accountIdentityDigest,
          finalUrl: profile.history.origin + "/",
          orderFound: false,
          hasNextPage: true,
          nextPage: 2,
        },
      }),
    ).toMatchObject({ accepted: true });
    // Continuation must match the same Run and profile.
    expect(
      await send({
        action: "claim",
        version,
        checkHistory: {
          ...profile,
          resume: parseShortcodeFor("run", "RUN-AAAA"),
        },
      }),
    ).toMatchObject({ claim: null });
    const pageTwo = await send({
      action: "claim",
      version,
      checkHistory: { ...profile, resume: code },
    });
    expect(pageTwo).toMatchObject({
      claim: { run: code, target: { page: 2, orderNumber: "SO-4567" } },
    });
    if (pageTwo.action !== "claim" || !pageTwo.claim)
      throw new Error("Missing page 2 claim");
    expect(
      await send({
        action: "report",
        version,
        run: code,
        lease: pageTwo.claim.lease,
        result: {
          kind: "missing_order",
          accountIdentityDigest: profile.accountIdentityDigest,
          finalUrl: profile.history.origin + "/",
          orderFound: true,
          hasNextPage: false,
        },
      }),
    ).toMatchObject({ accepted: true });
  });

  it("requires the current store bookmark on shared origins at discovery and report", async () => {
    const { db, vendor, account, send, historyProfile } =
      await setup("shopify.com");
    const ordersListUrl = "https://shopify.com/12345/account/orders";
    const profile = await historyProfile(
      "https://shopify.com",
      ordersListUrl,
      "shared-buyer",
    );
    await insert(db, "purchase", {
      displayLabel: "Shared store order",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: "SHP-100",
    });
    const bookmark = (url: string | null) =>
      repositoryQueries(db)
        .update(vendorTable)
        .set({
          agentHints: {
            ordersListUrl: url,
            pagination: null,
            orderLinkPattern: null,
            trackingUrlTemplate: null,
            notes: [],
          },
        })
        .where(eq(vendorTable.id, vendor.id));
    expect(
      await send({ action: "claim", version, histories: [profile] }),
    ).toMatchObject({ claim: null });
    await bookmark(ordersListUrl);
    const claimed = await send({
      action: "claim",
      version,
      histories: [profile],
    });
    if (claimed.action !== "claim" || !claimed.claim)
      throw new Error("Expected shared-origin claim");
    await bookmark("https://shopify.com/99999/account/orders");
    expect(
      await send({
        action: "check",
        version,
        run: claimed.claim.run,
        lease: claimed.claim.lease,
      }),
    ).toMatchObject({ accepted: false });
  });

  it("rejects revoked grants and reclaims expired leases on history runs", async () => {
    const { db, actor, primary, vendor, account, send, now, historyProfile } =
      await setup();
    const profile = await historyProfile();
    await insert(db, "purchase", {
      displayLabel: "Revocation fixture",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: "REV-100",
    });
    const first = await send({
      action: "claim",
      version,
      histories: [profile],
    });
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected initial claim");
    const reclaimed = await send(
      { action: "claim", version, pendingOnly: true, histories: [profile] },
      new Date(now.getTime() + BROWSER_EVIDENCE_LEASE_MS + 1000),
    );
    if (reclaimed.action !== "claim" || !reclaimed.claim)
      throw new Error("Expected reclaimed lease");
    expect(reclaimed.claim.run).toBe(first.claim.run);
    expect(reclaimed.claim.lease).not.toBe(first.claim.lease);

    await revokeMemberGrant(db, actor.userId, primary.grantId);
    await expect(
      send({
        action: "check",
        version,
        run: reclaimed.claim.run,
        lease: reclaimed.claim.lease,
      }),
    ).rejects.toThrow(GrantFenceError);
  });

  it("prioritizes shipped mail waits, drains pending leases, enforces pauses and quiet hours", async () => {
    const { db, send, orderId, request, profile, account, vendor } =
      await missingOrder();
    await insert(db, "shipment", {
      name: "Parcel",
      purpose: "incoming",
      orderId,
    });
    await insert(db, "purchase", {
      displayLabel: "Unitemized",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: "ORD-2026-2002",
    });
    const drain: BrowserEvidenceRequest = { ...request, pendingOnly: true };
    expect(await send(drain)).toMatchObject({ claim: null });
    // Quiet hours block automatic discovery.
    const night = at("2026-12-16T07:00:00Z");
    expect(await send(request, night)).toMatchObject({ claim: null });

    const first = await send(request);
    expect(first).toMatchObject({
      claim: {
        automatic: true,
        target: { kind: "missing_order", orderNumber: orderId },
      },
    });
    if (first.action !== "claim" || !first.claim)
      throw new Error("Missing initial claim");

    // Different profile cannot borrow the pending lease.
    const otherProfile = { ...profile, accountIdentityDigest: "b".repeat(64) };
    const retryAt = at("2026-12-15T18:06:00Z");
    expect(
      await send(
        {
          action: "claim",
          version,
          pendingOnly: true,
          histories: [otherProfile],
        },
        retryAt,
      ),
    ).toMatchObject({ claim: null });

    // Local pause preserves finite attempt budget with retryAfter.
    const pauseReport = await send({
      action: "report",
      version,
      run: first.claim.run,
      lease: first.claim.lease,
      profilePaused: true,
      result: { kind: "refused", reason: "challenge" },
    });
    expect(pauseReport).toMatchObject({
      accepted: true,
      retryAfter: at("2026-12-15T18:05:00Z").toISOString(),
    });
    const resumed = await send(drain, retryAt);
    expect(resumed).toMatchObject({
      claim: { run: first.claim.run, automatic: true },
    });
  });

  it("discovers another enrolled account while the first profile has a live lease", async () => {
    const { db, party, vendor, account, send } = await setup("studio.example");
    const otherVendor = await insert(db, "vendor", {
      name: "Other studio",
      browserDomains: ["atelier.example"],
    });
    const second = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: otherVendor.id,
    });
    const profiles = await Promise.all(
      [account, second].map(async (row) => ({
        history: {
          origin:
            row === account
              ? "https://studio.example"
              : "https://atelier.example",
          key: await sha256Hex(row.id),
        },
        vendorAccount: parseShortcodeFor("vendorAccount", row.shortcode),
        accountIdentityDigest: await sha256Hex("studio:" + row.id),
      })),
    );
    const order = (vendorAccountId: typeof account.id, orderId: string) =>
      insert(db, "purchase", {
        displayLabel: "Synthetic supplies",
        date: new Date().toISOString().slice(0, 10),
        vendorId: vendorAccountId === account.id ? vendor.id : otherVendor.id,
        vendorAccountId,
        orderId,
      });
    await order(account.id, "SO-101");
    const poll = { action: "claim", version, histories: profiles } as const;
    expect(await send(poll)).toMatchObject({
      claim: { target: { ...profiles[0], orderNumber: "SO-101" } },
    });
    await order(account.id, "SO-102");
    await order(second.id, "12-34567-89012");
    const secondClaim = await send(poll);
    expect(secondClaim).toMatchObject({
      claim: { target: { ...profiles[1], orderNumber: "12-34567-89012" } },
    });
    expect(secondClaim).not.toHaveProperty("busy");
    expect(await send(poll)).toMatchObject({ claim: null, busy: true });
  });

  it("rediscovers an expired result-less legacy Run and keeps historical Run rows parseable", async () => {
    const {
      db,
      actor,
      party,
      vendor,
      account,
      primary,
      send,
      now,
      historyProfile,
    } = await setup();
    const orderId = "ORD-LEGACY-99";
    await insert(db, "purchase", {
      displayLabel: "Legacy order",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId,
    });
    const vendorAccount = parseShortcodeFor("vendorAccount", account.shortcode);
    const legacyDigest = await sha256Hex("store:legacy-id");
    // Simulate a pre-migration legacy Run without `approval.history` that expired with null result.
    const legacyInput = {
      kind: "browser_evidence" as const,
      version: 1 as const,
      grantId: primary.grantId,
      automatic: true as const,
      approval: {
        kind: "missing_order" as const,
        vendorAccount,
        accountIdentityDigest: legacyDigest,
        orderNumber: orderId,
      },
      binding: "1".repeat(64),
      approvedUntil: at("2026-12-15T17:00:00Z").toISOString(),
      nextPage: 1,
      attempts: 0,
      leaseUntil: null,
      retryAfter: null,
      result: null,
    };
    expect(browserEvidenceRunInput.safeParse(legacyInput).success).toBe(true);
    const legacyCarrierInput = {
      ...legacyInput,
      approval: {
        kind: "carrier_tracking" as const,
        shipment: parseShortcodeFor("shipment", "SHIP-AAAA"),
        carrier: "fedex",
      },
      result: {
        kind: "carrier_tracking" as const,
        status: "in_transit" as const,
      },
    };
    expect(browserEvidenceRunInput.safeParse(legacyCarrierInput).success).toBe(
      true,
    );
    const clientKey = `browser-evidence:${await sha256Hex(
      JSON.stringify([
        primary.member.ledgerPartyId,
        ["missing_order", vendorAccount, orderId],
      ]),
    )}`;
    const legacyRow = await insert(db, "run", {
      actorUserId: actor.userId,
      actorName: "Synthetic Browser Member",
      actorEmail: "",
      ledgerPartyId: party.id,
      purpose: "background",
      trigger: "scheduled",
      status: "paused_offline",
      clientKey,
      input: legacyInput,
    });
    await expireBrowserEvidenceApprovals(db, now);
    const [expiredRow] = await repositoryQueries(db)
      .select({ status: run.status })
      .from(run)
      .where(eq(run.id, legacyRow.id));
    expect(expiredRow?.status).toBe("failed");

    const profile = await historyProfile();
    const rediscovered = await send({
      action: "claim",
      version,
      histories: [profile],
    });
    expect(rediscovered).toMatchObject({
      claim: {
        automatic: true,
        target: { ...profile, orderNumber: orderId, page: 1 },
      },
    });
    if (rediscovered.action !== "claim" || !rediscovered.claim)
      throw new Error("Expected rediscovered history Run");
    expect(rediscovered.claim.run).not.toBe(legacyRow.shortcode);

    // Completed legacy Run row remains readable by Run list projection.
    const completedLegacy = await insert(db, "run", {
      actorUserId: actor.userId,
      actorName: "Synthetic Browser Member",
      actorEmail: "",
      ledgerPartyId: party.id,
      purpose: "background",
      trigger: "scheduled",
      status: "completed",
      input: {
        ...legacyInput,
        result: {
          kind: "missing_order",
          orderFound: true,
          pagesRead: 1,
          receipt: { ignored: true },
        },
      } as unknown as typeof legacyInput,
    });
    const owner = buildActorContext(actor.userId);
    const read = await readRun(db, completedLegacy.shortcode, { actor: owner });
    expect(read?.outcomeLine).toBe(
      "Order ending in Y-99 · Found in order history",
    );
  });

  it("discovers carrier parcels from Vendor trackingUrlTemplate via trackingOrigins and blocks template origin drift", async () => {
    const { db, vendor, account, send, party, now, primary } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: shiftPlainDate(householdLocalDate(), -120),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await insert(db, "vendor", {
      name: "UPS",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: UPS_TEMPLATE,
        notes: [],
      },
    });
    const unconfigured = await insert(db, "vendor", { name: "USPS" });
    expect(await listTrackingSites(db)).toEqual([
      { origin: UPS_ORIGIN, label: "UPS" },
    ]);

    const number = "1Z0000000000000000";
    await parcelFixture(db, buy, carrier)([number], false);
    await parcelFixture(
      db,
      buy,
      unconfigured,
    )(["9400000000000000000000"], false);

    // Unconfigured USPS vendor produces no claim even when its origin is granted.
    expect(
      await send({
        action: "claim",
        version,
        trackingOrigins: [USPS_ORIGIN],
      }),
    ).toMatchObject({ claim: null });

    // Saved Shop link within template origin is selected and falls back to template on refusal.
    const url = "https://www.ups.com/tracking/" + number;
    await insert(db, "shopOrder", {
      ledgerPartyId: party.id,
      linkedPurchaseId: buy.id,
      source: "shopify",
      shopOrderId: "source-fixture",
      displayName: "Synthetic shipment",
      rawPayload: {
        fulfillment: {
          events: [{ tracking_number: number, tracking_url: url }],
        },
      },
    });
    const got = await send(
      {
        action: "claim",
        version,
        trackingOrigins: [UPS_ORIGIN],
        parcelLinks: "paths",
      },
      now,
      true,
    );
    if (
      got.action !== "claim" ||
      !got.claim ||
      got.claim.target.kind !== "carrier_tracking"
    )
      throw new Error("Expected origin-based carrier claim");
    expect(got.claim.target.destinationUrl).toBe(
      `https://www.ups.com/track?tracknum=${number}`,
    );
    expect(got.claim.target.sourceUrl).toBe(url);
    expect(got.claim.target.carrier).toBeUndefined();
    expect(browserEvidenceDestination(got.claim.target)?.href).toBe(url);

    // Changing the Vendor's template to a different origin fails check with scope_changed.
    await repositoryQueries(db)
      .update(vendorTable)
      .set({
        agentHints: {
          ordersListUrl: null,
          pagination: null,
          orderLinkPattern: null,
          trackingUrlTemplate: "https://evil.example/track?id={trackingNumber}",
          notes: [],
        },
      })
      .where(eq(vendorTable.id, carrier.id));
    expect(
      await send({
        action: "check",
        version,
        run: got.claim.run,
        lease: got.claim.lease,
      }),
    ).toMatchObject({ accepted: false });

    // Restore template and verify legacy `.135` `carriers` poll omits `destinationUrl`.
    await repositoryQueries(db)
      .update(vendorTable)
      .set({
        agentHints: {
          ordersListUrl: null,
          pagination: null,
          orderLinkPattern: null,
          trackingUrlTemplate: UPS_TEMPLATE,
          notes: [],
        },
      })
      .where(eq(vendorTable.id, carrier.id));
    const afterLease = new Date(
      now.getTime() + BROWSER_EVIDENCE_LEASE_MS + 1000,
    );
    const compat = await handleBrowserEvidence(
      db,
      primary,
      { action: "claim", version, carriers: ["ups"] },
      afterLease,
      true,
    );
    if (
      compat.action !== "claim" ||
      !compat.claim ||
      compat.claim.target.kind !== "carrier_tracking"
    )
      throw new Error("Expected compat carrier claim");
    expect(compat.claim.target.carrier).toBe("ups");
    expect(compat.claim.target.destinationUrl).toBeUndefined();
    expect(
      await handleBrowserEvidence(
        db,
        primary,
        {
          action: "report",
          version,
          run: compat.claim.run,
          lease: compat.claim.lease,
          result: {
            kind: "parcel_page",
            finalUrl: UPS_ORIGIN,
            trackingNumber: number,
            excerpt: `Parcel ${number}\nCarrier status: delivered`,
          },
        },
        new Date(afterLease.getTime() + 1000),
        true,
        async () => ({
          numberQuote: number,
          statusQuote: "delivered",
          status: "delivered",
        }),
      ),
    ).toMatchObject({ accepted: true, verifiedStatus: "delivered" });
    expect(await repositoryQueries(db).select().from(purchase)).toHaveLength(1);
    expect(await repositoryQueries(db).select().from(expense)).toHaveLength(0);
  });

  it("retains parcel evidence with cooldowns, resumeParcel, aiUsage detail, and busy tracking", async () => {
    const {
      db,
      vendor,
      account,
      send,
      primary,
      other: secondary,
      now,
    } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: householdLocalDate(),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await insert(db, "vendor", {
      name: "UPS",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: UPS_TEMPLATE,
        notes: [],
      },
    });
    const usps = await insert(db, "vendor", {
      name: "USPS",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: USPS_TEMPLATE,
        notes: [],
      },
    });
    expect(await listTrackingSites(db)).toEqual([
      { origin: UPS_ORIGIN, label: "UPS" },
      { origin: USPS_ORIGIN, label: "USPS" },
    ]);

    const number = "1Z8888888888888888";
    await parcelFixture(db, buy, carrier)([number], false);
    const poll: BrowserEvidenceRequest = {
      action: "claim",
      version,
      trackingOrigins: [UPS_ORIGIN],
    };
    const review = (time: Date, grant = primary) =>
      handleBrowserEvidence(db, grant, poll, time, true);

    const first = await review(now);
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected carrier claim");
    expect(first).not.toHaveProperty("busy");
    // Busy scope reports busy=true on overlapping poll, idle on unrelated origin.
    expect(await review(now)).toMatchObject({ claim: null, busy: true });
    const otherOrigin = await send(
      { action: "claim", version, trackingOrigins: [USPS_ORIGIN] },
      now,
      true,
    );
    expect(otherOrigin).toMatchObject({ claim: null });
    expect(otherOrigin).not.toHaveProperty("busy");

    // Report in_transit via parcel_page AI review.
    expect(
      await handleBrowserEvidence(
        db,
        primary,
        {
          action: "report",
          version,
          run: first.claim.run,
          lease: first.claim.lease,
          result: {
            kind: "parcel_page",
            finalUrl: UPS_ORIGIN,
            trackingNumber: number,
            excerpt: `Parcel ${number}\nCarrier status: in_transit`,
          },
        },
        now,
        true,
        async () => ({
          numberQuote: number,
          statusQuote: "in_transit",
          status: "in_transit",
        }),
      ),
    ).toMatchObject({ accepted: true, verifiedStatus: "in_transit" });

    // Evidence Run reports coordinatorModel only from parcel-review aiUsage.
    expect(await loadRunDetail(db, first.claim.run)).toMatchObject({
      coordinatorModel: null,
      agentModelMs: 0,
    });
    const [saved] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, first.claim.run));
    if (!saved) throw new Error("Missing Run");
    await repositoryQueries(db).insert(aiUsage).values({
      provider: "openai",
      model: "synthetic-reader",
      operation: "parcel-review",
      runId: saved.id,
      durationMs: 900,
      transport: "gateway",
      feature: "parcel-review",
    });
    expect(await loadRunDetail(db, first.claim.run)).toMatchObject({
      coordinatorModel: "synthetic-reader",
      agentModelMs: 900,
    });

    // 4-hour cooldown after in_transit.
    expect(await review(at("2026-12-15T21:59:00Z"))).toMatchObject({
      claim: null,
    });
    const due = await review(at("2026-12-15T22:00:00Z"));
    if (due.action !== "claim" || !due.claim)
      throw new Error("Expected review after transit cooldown");
    expect(
      await send(
        {
          action: "report",
          version,
          run: due.claim.run,
          lease: due.claim.lease,
          result: { kind: "refused", reason: "challenge" },
        },
        at("2026-12-15T22:00:00Z"),
      ),
    ).toMatchObject({ accepted: true });

    // Explicit resumeParcel works overnight only for the owning grant & matching origin.
    const night = at("2026-12-16T08:01:00Z");
    expect(await review(night)).toMatchObject({ claim: null });
    expect(
      await handleBrowserEvidence(
        db,
        secondary,
        {
          action: "claim",
          version,
          trackingOrigins: [UPS_ORIGIN],
          resumeParcel: due.claim.run,
        },
        night,
        true,
      ),
    ).toMatchObject({ claim: null });
    expect(
      await handleBrowserEvidence(
        db,
        primary,
        {
          action: "claim",
          version,
          trackingOrigins: [USPS_ORIGIN],
          resumeParcel: due.claim.run,
        },
        night,
        true,
      ),
    ).toMatchObject({ claim: null });
    const resumed = await handleBrowserEvidence(
      db,
      primary,
      {
        action: "claim",
        version,
        trackingOrigins: [UPS_ORIGIN],
        resumeParcel: due.claim.run,
      },
      night,
      true,
    );
    expect(resumed).toMatchObject({
      claim: { target: { trackingNumber: number } },
    });
    expect(await repositoryQueries(db).select().from(shipment)).toHaveLength(1);
    expect(usps.id).toBeTruthy();
  });

  it("supports multiword carriers, caps long Vendor labels, validates FedEx 20-digit 92-prefix numbers, and supersedes origin-mismatched pending Runs", async () => {
    const { db, actor, party, vendor, account, primary, send, now } =
      await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Carrier edge cases",
      date: householdLocalDate(),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const longName = "X".repeat(150);
    const betterTrucks = await insert(db, "vendor", {
      name: "Better Trucks",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://track.bettertrucks.example/track?id={trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: longName,
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://long.carrier.example/track?id={trackingNumber}",
        notes: [],
      },
    });
    const fedex = await insert(db, "vendor", {
      name: "FedEx",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://www.fedex.com/fedextrack/?trknbr={trackingNumber}",
        notes: [],
      },
    });
    const sites = await listTrackingSites(db);
    expect(
      sites.find((s) => s.origin === "https://long.carrier.example")?.label
        .length,
    ).toBe(120);

    // Multiword carrier claims cleanly with no compat slug.
    const btNum = "BT123456789012";
    await parcelFixture(db, buy, betterTrucks)([btNum], false);
    const btClaim = await send(
      {
        action: "claim",
        version,
        trackingOrigins: ["https://track.bettertrucks.example"],
      },
      now,
      true,
    );
    expect(btClaim).toMatchObject({
      claim: {
        target: {
          kind: "carrier_tracking",
          destinationUrl: `https://track.bettertrucks.example/track?id=${btNum}`,
          trackingNumber: btNum,
        },
      },
    });

    // FedEx accepts 20-digit 92-prefix tracking numbers and rejects 14-digit ones.
    const fxBad = "12345678901234";
    const fxGood = "92123456789012345678";
    const fxCreated = await parcelFixture(
      db,
      buy,
      fedex,
    )([fxBad, fxGood], false);
    // Simulate a pre-migration unleased pending Run without `approval.origin`.
    const goodShipmentCode = parseShortcodeFor(
      "shipment",
      fxCreated.shipmentIds[1]!,
    );
    const pendingClaim = await send(
      {
        action: "claim",
        version,
        trackingOrigins: ["https://www.fedex.com"],
      },
      now,
      true,
    );
    expect(pendingClaim).toMatchObject({
      claim: {
        target: {
          kind: "carrier_tracking",
          trackingNumber: fxGood,
        },
      },
    });
    if (pendingClaim.action !== "claim" || !pendingClaim.claim)
      throw new Error("Expected FedEx 20-digit 92-prefix claim");

    // Supersede an unleased paused_offline Run whose approval.origin differs.
    const [fxRow] = await repositoryQueries(db)
      .select({ input: run.input, id: run.id })
      .from(run)
      .where(eq(run.shortcode, pendingClaim.claim.run));
    const parsedFx = browserEvidenceRunInput.parse(fxRow?.input);
    await repositoryQueries(db)
      .update(run)
      .set({
        dispatchEventId: null,
        input: {
          ...parsedFx,
          leaseUntil: null,
          approval: {
            kind: "carrier_tracking",
            shipment: goodShipmentCode,
            carrier: "fedex",
          },
        },
      })
      .where(eq(run.id, fxRow!.id));
    const superseded = await handleBrowserEvidence(
      db,
      primary,
      {
        action: "claim",
        version,
        trackingOrigins: ["https://www.fedex.com"],
      },
      new Date(now.getTime() + 5_000),
      true,
    );
    expect(superseded).toMatchObject({
      claim: {
        target: {
          kind: "carrier_tracking",
          trackingNumber: fxGood,
          destinationUrl: `https://www.fedex.com/fedextrack/?trknbr=${fxGood}`,
        },
      },
    });
    if (superseded.action !== "claim" || !superseded.claim)
      throw new Error("Expected superseded Run");
    expect(superseded.claim.run).not.toBe(pendingClaim.claim.run);
    expect(actor.userId && party.id).toBeTruthy();
  });

  it("includes only verified non-platform Vendor domains in automaticTrackingOrigins", async () => {
    const { db } = ctx;
    await insert(db, "vendor", {
      name: "Postal Example",
      website: "https://www.usps.example",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://tools.usps.example/track?id={trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: "Parcel Example",
      browserDomains: ["parcel.example"],
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: "https://track.parcel.example/p/{trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: "Mismatch Carrier",
      website: "https://unrelated.example",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://tracker.mismatch.example/t/{trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: "Missing Domain Carrier",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://unverified.carrier.example/t/{trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: "MyShopify Carrier",
      browserDomains: ["acme.myshopify.com"],
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate:
          "https://acme.myshopify.com/track/{trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: "Shopify Carrier",
      website: "https://shopify.com",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: "https://shop.shopify.com/track/{trackingNumber}",
        notes: [],
      },
    });
    // Unverified duplicate alphabetically before a verified Vendor sharing the same origin.
    await insert(db, "vendor", {
      name: "Alpha Alias Carrier",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: "https://track.shared.example/t/{trackingNumber}",
        notes: [],
      },
    });
    await insert(db, "vendor", {
      name: "Zulu Owner Carrier",
      website: "https://www.shared.example",
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate: "https://track.shared.example/t/{trackingNumber}",
        notes: [],
      },
    });

    const siteConfig = await listTrackingSiteConfig(db);
    expect(siteConfig.trackingSites.map((site) => site.origin)).toEqual(
      expect.arrayContaining([
        "https://tools.usps.example",
        "https://track.parcel.example",
        "https://tracker.mismatch.example",
        "https://unverified.carrier.example",
        "https://acme.myshopify.com",
        "https://shop.shopify.com",
        "https://track.shared.example",
      ]),
    );
    expect(siteConfig.automaticTrackingOrigins.toSorted()).toEqual([
      "https://tools.usps.example",
      "https://track.parcel.example",
      "https://track.shared.example",
    ]);
  });
});
