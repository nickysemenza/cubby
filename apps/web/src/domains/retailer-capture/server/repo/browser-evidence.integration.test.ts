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

import { readRun } from "~/domains/run/server/repo/run";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import { listTrackingSiteConfig } from "~/domains/shipment/server/repo/browser-carrier-target";
import { datedDeliveryEstimate } from "~/domains/shipment/server/repo/estimate";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { shipmentTrackingReport } from "~/domains/shipment/server/repo/report-shipment";
import {
  mutateWorkPriority,
  readWorkPriorities,
} from "~/domains/work/server/repo/work-priority";
import { readMemberWorkLedger } from "~/domains/work/server/service/work-ledger";
import {
  admissionClockOffset,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  aiUsage,
  decisionCurrentState,
  expense,
  purchase,
  run,
  shipment,
  vendor as vendorTable,
} from "~/server/db/schema";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import {
  BROWSER_GRANT_HEADER,
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
} from "../operations/capture-endpoint";
import { captureDepsForDatabase } from "../operations/capture-routes";
import {
  expireBrowserEvidenceApprovals,
  handleBrowserEvidence,
  readParcelBrowserChecks,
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
    const send = (request: BrowserEvidenceRequest, time = now) =>
      handleBrowserEvidence(db, primary, request, time);
    return {
      db,
      actor,
      party,
      vendor,
      account,
      primary,
      now,
      other,
      send,
    };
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
      estimateDay?: string,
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
              ...(estimateDay
                ? [
                    {
                      ...datedDeliveryEstimate(estimateDay, estimateDay)!,
                      rawStatus: "Synthetic delivery estimate",
                      location: null,
                      carrierId: null,
                      carrierName: carrier.name,
                      trackingNumber: number,
                    },
                  ]
                : []),
            ],
          })),
        },
        ctx.actor,
      );
  }

  const carrierWith = (trackingUrlTemplate: string, name = "Fixture carrier") =>
    insert(ctx.db, "vendor", {
      name,
      agentHints: {
        ordersListUrl: null,
        pagination: null,
        orderLinkPattern: null,
        trackingUrlTemplate,
        notes: [],
      },
    });

  it("rejects revoked grants and reclaims expired leases", async () => {
    const { db, actor, primary, vendor, account, send, now } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Revocation fixture",
      date: householdLocalDate(),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    await parcelFixture(
      db,
      buy,
      await carrierWith(UPS_TEMPLATE),
    )(["1Z7777777777777777"]);
    const poll: BrowserEvidenceRequest = {
      action: "claim",
      version,
      trackingOrigins: [UPS_ORIGIN],
    };
    const first = await send(poll);
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected initial claim");
    const reclaimed = await send(
      { ...poll, pendingOnly: true },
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

  it("drops a page opened for an order search and ends its Run", async () => {
    const { db, account, primary, send, now } = await setup();
    const profile = {
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: "1".repeat(64),
      history: { origin: "https://store.example", key: "2".repeat(64) },
    };
    const lease = crypto.randomUUID();
    const hash = await sha256Hex(JSON.stringify([lease, null]));
    const dispatchEventId = [
      hash.slice(0, 8),
      hash.slice(8, 12),
      "8" + hash.slice(13, 16),
      "a" + hash.slice(17, 20),
      hash.slice(20, 32),
    ].join("-");
    const open = await insert(db, "run", {
      actorUserId: ctx.actor.userId,
      ledgerPartyId: primary.member.ledgerPartyId,
      actorName: primary.memberName,
      actorEmail: "",
      purpose: "background",
      trigger: "scheduled",
      status: "paused_offline",
      dispatchEventId,
      input: {
        kind: "browser_evidence",
        version,
        automatic: true,
        grantId: primary.grantId,
        approval: {
          kind: "missing_order",
          ...profile,
          orderNumber: "SO-4567",
        },
        binding: "3".repeat(64),
        approvedUntil: new Date(now.getTime() + 86_400_000).toISOString(),
        nextPage: 1,
        attempts: 1,
        leaseUntil: new Date(now.getTime() + 60_000).toISOString(),
        retryAfter: null,
        result: null,
      },
    });
    expect(
      await send({
        action: "check",
        version,
        run: parseShortcodeFor("run", open.shortcode),
        lease,
      }),
    ).toMatchObject({ accepted: false });
    expect(
      await repositoryQueries(db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, open.id)),
    ).toEqual([{ status: "failed" }]);
  });

  it("rejects a legacy v4 dispatchEventId lease without ending its Run", async () => {
    const { db, account, primary, send, now } = await setup();
    const profile = {
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: "1".repeat(64),
      history: { origin: "https://store.example", key: "2".repeat(64) },
    };
    const lease = crypto.randomUUID();
    const open = await insert(db, "run", {
      actorUserId: ctx.actor.userId,
      ledgerPartyId: primary.member.ledgerPartyId,
      actorName: primary.memberName,
      actorEmail: "",
      purpose: "background",
      trigger: "scheduled",
      status: "paused_offline",
      dispatchEventId: lease,
      input: {
        kind: "browser_evidence",
        version,
        automatic: true,
        grantId: primary.grantId,
        approval: {
          kind: "missing_order",
          ...profile,
          orderNumber: "SO-4567",
        },
        binding: "3".repeat(64),
        approvedUntil: new Date(now.getTime() + 86_400_000).toISOString(),
        nextPage: 1,
        attempts: 1,
        leaseUntil: new Date(now.getTime() + 60_000).toISOString(),
        retryAfter: null,
        result: null,
      },
    });
    expect(
      await send({
        action: "check",
        version,
        run: parseShortcodeFor("run", open.shortcode),
        lease,
      }),
    ).toMatchObject({ accepted: false });
    expect(
      await repositoryQueries(db)
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, open.id)),
    ).toEqual([{ status: "paused_offline" }]);
  });

  it.each([false, true])(
    "serves compatible parcel claims when shipment details are requested (%s)",
    async (includeShipment) => {
      const { db, actor, vendor, account, now, party } = await setup();
      const installation = crypto.randomUUID();
      const older = await resolveBrowserInstance(
        db,
        actor.userId,
        installation,
        {
          autoRegister: true,
        },
      );
      if (older.kind !== "active") throw new Error("No older browser");
      const buy = await insert(db, "purchase", {
        displayLabel: "Synthetic supplies",
        date: householdLocalDate(),
        vendorId: vendor.id,
        vendorAccountId: account.id,
      });
      const scanDay = shiftPlainDate(householdLocalDate(), -1);
      const etaDay = shiftPlainDate(householdLocalDate(), 4);
      const recorded = await parcelFixture(
        db,
        buy,
        await carrierWith(UPS_TEMPLATE),
      )(["1Z6666666666666666"], false, scanDay, etaDay);
      const code = recorded.shipmentIds[0]!;
      expect(
        await readMemberWorkLedger(db, party.id, { id: code }),
      ).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            id: code,
            check: "carrier_tracking",
            executor: "external",
          }),
        ]),
      });
      expect(await repositoryQueries(db).select().from(run)).toHaveLength(0);
      const { commandsNext } = createCaptureHandlers({
        ...captureDepsForDatabase(
          db,
          {},
          { authenticateSession: async () => ({ userId: actor.userId }) },
        ),
        // Quiet hours would hold the parcel back.
        browserEvidence: (grant, request) =>
          handleBrowserEvidence(db, grant, request, now),
      });
      const response = await commandsNext.POST({
        params: {},
        request: new Request(
          "https://cubby.example/api/capture/commands/next",
          {
            method: "POST",
            headers: {
              origin: PINNED_CHROME_EXTENSION_ORIGIN,
              "content-type": "application/json",
              [BROWSER_INSTANCE_HEADER]: installation,
              [BROWSER_GRANT_HEADER]: older.grant.id,
            },
            // The old release sends all of this except the top-level opt-in.
            body: JSON.stringify({
              parcelLinks: true,
              parcelPaths: true,
              parcelReview: true,
              trackingOrigins: [UPS_ORIGIN],
              evidence: { version, action: "claim" },
              ...(includeShipment && { evidenceShipment: true }),
              skipImages: true,
            }),
          },
        ),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        command: null,
        evidence: {
          claim: { target: { trackingNumber: "1Z6666666666666666" } },
        },
      });
      expect(body.evidence.claim.shipment).toEqual(
        includeShipment
          ? { shortcode: code, lastEventDay: scanDay }
          : undefined,
      );
    },
  );

  it("ends an expired result-less legacy Run and keeps historical Run rows parseable", async () => {
    const { db, actor, party, vendor, account, primary, now } = await setup();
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
    const legacyRow = await insert(db, "run", {
      actorUserId: actor.userId,
      actorName: "Synthetic Browser Member",
      actorEmail: "",
      ledgerPartyId: party.id,
      purpose: "background",
      trigger: "scheduled",
      status: "paused_offline",
      input: legacyInput,
    });
    await expireBrowserEvidenceApprovals(db, now);
    const [expiredRow] = await repositoryQueries(db)
      .select({ status: run.status })
      .from(run)
      .where(eq(run.id, legacyRow.id));
    expect(expiredRow?.status).toBe("failed");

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
    const { db, vendor, account, send, party, now } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: shiftPlainDate(householdLocalDate(), -120),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await carrierWith(UPS_TEMPLATE, "UPS");
    const unconfigured = await insert(db, "vendor", { name: "USPS" });
    expect((await listTrackingSiteConfig(db)).trackingSites).toEqual([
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
      },
      now,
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
    expect(got.claim.target).not.toHaveProperty("carrier");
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
    const carrier = await carrierWith(UPS_TEMPLATE, "UPS");
    await carrierWith(USPS_TEMPLATE, "USPS");
    expect((await listTrackingSiteConfig(db)).trackingSites).toEqual([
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
      handleBrowserEvidence(db, grant, poll, time);

    const first = await review(now);
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected carrier claim");
    expect(first).not.toHaveProperty("busy");
    // Busy scope reports busy=true on overlapping poll, idle on unrelated origin.
    expect(await review(now)).toMatchObject({ claim: null, busy: true });
    const otherOrigin = await send(
      { action: "claim", version, trackingOrigins: [USPS_ORIGIN] },
      now,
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
        async () => ({
          numberQuote: number,
          statusQuote: "in_transit",
          status: "in_transit",
        }),
      ),
    ).toMatchObject({ accepted: true, verifiedStatus: "in_transit" });
    const [parcel] = await repositoryQueries(db)
      .select({ code: shipment.shortcode })
      .from(shipment);
    if (!parcel) throw new Error("Missing fixture Shipment");
    expect(
      await readParcelBrowserChecks(db, primary.member, parcel.code, now),
    ).toMatchObject({
      lastSuccess: { at: now, status: "in_transit" },
      nextAt: at("2026-12-15T22:00:00Z"),
    });
    expect(
      await shipmentTrackingReport(
        db,
        parcel.code,
        async () => ({ id: primary.member.ledgerPartyId }),
        ctx.actor,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Chrome tracking checks",
          rows: [
            expect.objectContaining({
              entity: "run",
              id: first.claim.run,
              title: "Checked · In transit",
              time: { kind: "instant", value: now.toISOString() },
            }),
          ],
        }),
      ]),
    );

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
    );
    expect(resumed).toMatchObject({
      claim: { target: { trackingNumber: number } },
    });
    expect(await repositoryQueries(db).select().from(shipment)).toHaveLength(1);
  });

  it.each(["Chrome", "shipment evidence"])(
    "releases a tracking boost on verified delivery from %s",
    async (source) => {
      const { db, actor, party, vendor, account, primary, send, now } =
        await setup();
      const buy = await insert(db, "purchase", {
        displayLabel: "Synthetic parcel order",
        date: householdLocalDate(),
        vendorId: vendor.id,
        vendorAccountId: account.id,
      });
      const carrier = await carrierWith(UPS_TEMPLATE, "UPS");
      const number = "1Z0000000000000001";
      const record = parcelFixture(db, buy, carrier);
      await record([number]);
      const [parcel] = await repositoryQueries(db)
        .select({ code: shipment.shortcode })
        .from(shipment)
        .where(eq(shipment.purchaseId, buy.id));
      const outcome = { id: parcel!.code, check: "carrier_tracking" };
      await mutateWorkPriority(db, actor, party.id, {
        ...outcome,
        intent: "boost",
        reason: "Track this parcel",
        revision: null,
      });
      expect((await readWorkPriorities(db, party.id, [outcome])).size).toBe(1);

      if (source === "Chrome") {
        const claimed = await send({
          action: "claim",
          version,
          trackingOrigins: [UPS_ORIGIN],
        });
        if (claimed.action !== "claim" || !claimed.claim)
          throw new Error("Expected carrier check");
        const retained = await handleBrowserEvidence(
          db,
          primary,
          {
            action: "report",
            version,
            run: claimed.claim.run,
            lease: claimed.claim.lease,
            result: {
              kind: "parcel_page",
              finalUrl: UPS_ORIGIN,
              trackingNumber: number,
              excerpt: `Parcel ${number}\nDelivered`,
            },
          },
          now,
          async () => ({
            status: "delivered",
            numberQuote: number,
            statusQuote: "Delivered",
          }),
        );
        if (
          retained.action !== "report" ||
          retained.verifiedStatus !== "delivered"
        )
          throw new Error("Expected a verified delivery");
      } else {
        await record([number], true);
      }

      expect((await readWorkPriorities(db, party.id, [outcome])).size).toBe(0);
      const [release] = await repositoryQueries(db)
        .select({ value: decisionCurrentState.value })
        .from(decisionCurrentState)
        .where(eq(decisionCurrentState.slot, `${outcome.id}:${outcome.check}`));
      expect(release?.value).toMatchObject({ action: "expire" });
    },
  );

  it("refreshes an out-for-delivery UPS parcel when due ahead of a newer purchase with a boost", async () => {
    const { db, actor, party, vendor, account, primary, send, now } =
      await setup();
    const carrier = await carrierWith(UPS_TEMPLATE, "UPS");
    const today = householdLocalDate();
    const makePurchase = (date: string) =>
      insert(db, "purchase", {
        displayLabel: "Fixture order",
        date,
        vendorId: vendor.id,
        vendorAccountId: account.id,
      });
    const older = await makePurchase(shiftPlainDate(today, -5));
    const number = "1Z0000000000000001";
    await parcelFixture(db, older, carrier)([number]);
    const poll: BrowserEvidenceRequest = {
      action: "claim",
      version,
      trackingOrigins: [UPS_ORIGIN],
    };
    const claim = await send(poll);
    if (claim.action !== "claim" || !claim.claim)
      throw new Error("Expected the first UPS check");
    expect(
      await handleBrowserEvidence(
        db,
        primary,
        {
          action: "report",
          version,
          run: claim.claim.run,
          lease: claim.claim.lease,
          result: {
            kind: "parcel_page",
            finalUrl: UPS_ORIGIN,
            trackingNumber: number,
            excerpt: `Parcel ${number}\nOut for delivery`,
          },
        },
        now,
        async () => ({
          numberQuote: number,
          statusQuote: "Out for delivery",
          status: "out_for_delivery",
        }),
      ),
    ).toMatchObject({ verifiedStatus: "out_for_delivery" });
    const newer = await makePurchase(today);
    await parcelFixture(db, newer, carrier)(["1Z0000000000000002"]);
    await mutateWorkPriority(db, actor, party.id, {
      id: newer.shortcode,
      check: "purchase_itemization",
      intent: "boost",
      revision: null,
      reason: "Synthetic purchase boost",
    });
    const due = await send(poll, at("2026-12-15T19:00:00Z"));
    if (due.action !== "claim" || !due.claim)
      throw new Error("Expected the due UPS refresh");
    expect(due.claim.target.trackingNumber).toBe(number);
    const [successor] = await repositoryQueries(db)
      .select({ notes: run.notes })
      .from(run)
      .where(eq(run.shortcode, due.claim.run));
    expect(successor?.notes).toContain("out for delivery");
  });

  it("supports multiword carriers, caps long Vendor labels, validates FedEx 20-digit 92-prefix numbers, and supersedes origin-mismatched pending Runs", async () => {
    const { db, vendor, account, primary, send, now } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Carrier edge cases",
      date: householdLocalDate(),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const longName = "X".repeat(150);
    const betterTrucks = await carrierWith(
      "https://track.bettertrucks.example/track?id={trackingNumber}",
      "Better Trucks",
    );
    await carrierWith(
      "https://long.carrier.example/track?id={trackingNumber}",
      longName,
    );
    const fedex = await carrierWith(
      "https://www.fedex.com/fedextrack/?trknbr={trackingNumber}",
      "FedEx",
    );
    const sites = (await listTrackingSiteConfig(db)).trackingSites;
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
