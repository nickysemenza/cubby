import {
  BROWSER_EVIDENCE_LEASE_MS,
  browserEvidenceDestination,
  type BrowserEvidenceApproval,
  type BrowserEvidenceRequest,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { admissionClockOffset } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase } from "~/server/db/schema";

import { handleBrowserEvidence } from "./browser-evidence";
import {
  GrantFenceError,
  resolveBrowserInstance,
  revokeMemberGrant,
} from "./grants";

const at = (iso: string) => new Date(Date.parse(iso) - admissionClockOffset());
const version = 1;
const orderNumber = "12-34567-89012";

describe("browser evidence acquisition", () => {
  const ctx = withTestDb();

  async function setup(domain = "ebay.com") {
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
    const approval: BrowserEvidenceApproval = {
      kind: "missing_order",
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: await sha256Hex("ebay:fixture-buyer"),
      orderNumber,
    };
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
      approval,
      send,
    };
  }

  it("shares one quiet case, leases only to the approved profile, and resumes after every verified page", async () => {
    const { db, other, approval, send, now } = await setup();
    const first = await send({ action: "approve", version, approval });
    expect(first).toMatchObject({ state: "waiting", run: expect.any(String) });
    expect(await send({ action: "approve", version, approval })).toEqual(first);
    expect(
      await handleBrowserEvidence(
        db,
        other,
        { action: "approve", version, approval },
        now,
      ),
    ).toMatchObject({ state: "unavailable", run: null });
    expect(
      await handleBrowserEvidence(db, other, { action: "claim", version }, now),
    ).toMatchObject({ claim: null });
    expect(
      await send({ action: "claim", version }, at("2026-12-16T08:00:00Z")),
    ).toMatchObject({ claim: null });

    for (let page = 1; page <= 9; page += 1) {
      const result = await send({ action: "claim", version });
      if (
        result.action !== "claim" ||
        !result.claim ||
        result.claim.target.kind !== "missing_order"
      )
        throw new Error("Expected order history claim");
      const claim = result.claim;
      expect(claim.target).toMatchObject({ page, orderNumber });
      expect(await send({ action: "claim", version })).toMatchObject({
        claim: null,
      });
      expect(
        await send({
          action: "check",
          version,
          run: claim.run,
          lease: claim.lease,
        }),
      ).toMatchObject({ accepted: true });
      const observation = {
        kind: "missing_order" as const,
        finalUrl: browserEvidenceDestination(claim.target)!.href,
        accountIdentityDigest: approval.accountIdentityDigest,
        orderFound: page === 9,
        hasNextPage: page < 9,
      };
      expect(
        await send({
          action: "report",
          version,
          run: claim.run,
          lease: claim.lease,
          result: { ...observation, accountIdentityDigest: "a".repeat(64) },
        }),
      ).toMatchObject({ accepted: false });
      expect(
        await send({
          action: "report",
          version,
          run: claim.run,
          lease: claim.lease,
          result: observation,
        }),
      ).toMatchObject({ accepted: true });
      expect(
        await send({
          action: "report",
          version,
          run: claim.run,
          lease: claim.lease,
          result: observation,
        }),
      ).toMatchObject({ accepted: false });
    }
    if (first.action !== "approve" || !first.run)
      throw new Error("Expected approval");
    expect(
      await send({ action: "preview", version, run: first.run }),
    ).toMatchObject({
      preview: {
        state: "finished",
        result: { kind: "missing_order", orderFound: true, pagesRead: 9 },
      },
    });
    expect(await repositoryQueries(db).select().from(purchase)).toHaveLength(0);
    expect(await repositoryQueries(db).select().from(expense)).toHaveLength(0);
  });

  it("reclaims a restarted worker's page with a fresh lease and rejects revoked results", async () => {
    const { db, actor, primary, approval, send, now } = await setup();
    await send({ action: "approve", version, approval });
    const first = await send({ action: "claim", version });
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected claim");
    const restart = new Date(now.getTime() + BROWSER_EVIDENCE_LEASE_MS);
    const next = await send({ action: "claim", version }, restart);
    if (next.action !== "claim" || !next.claim)
      throw new Error("Expected reclaimed page");
    expect(next.claim.run).toBe(first.claim.run);
    expect(next.claim.target).toEqual(first.claim.target);
    expect(next.claim.lease).not.toBe(first.claim.lease);
    const old = {
      action: "check",
      version,
      run: first.claim.run,
      lease: first.claim.lease,
    } as const;
    expect(await send(old, restart)).toMatchObject({ accepted: false });
    expect(await revokeMemberGrant(db, actor.userId, primary.grantId)).toBe(
      true,
    );
    await expect(
      send({ ...old, lease: next.claim.lease }, restart),
    ).rejects.toBeInstanceOf(GrantFenceError);
  });

  it("honors a retained order and a manual pause without reopening work", async () => {
    const { db, vendor, account, approval, send } = await setup();
    const first = await send({ action: "approve", version, approval });
    if (first.action !== "approve" || !first.run)
      throw new Error("Expected approval");
    expect(
      await send({ action: "pause", version, run: first.run, paused: true }),
    ).toMatchObject({ accepted: true });
    expect(await send({ action: "approve", version, approval })).toEqual(first);
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: null,
    });

    const retained = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: "2026-12-15",
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: orderNumber,
    });
    expect(await send({ action: "approve", version, approval })).toEqual(first);
    await insert(db, "expense", {
      purchaseId: retained.id,
      lineKind: "principal",
      name: "Fixture item",
      cost: 1000n,
      date: "2026-12-15",
      costType: "tools",
      trade: "other",
    });
    expect(await send({ action: "approve", version, approval })).toMatchObject({
      state: "already_covered",
    });
    expect(
      await send({ action: "pause", version, run: first.run, paused: false }),
    ).toMatchObject({ accepted: false });
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: null,
    });
  });

  it("requires opt-in for incomplete Amazon orders and shares the lease across repeat signals", async () => {
    const { db, vendor, account, send } = await setup("amazon.com");
    const orderId = "123-1234567-1234567";
    await insert(db, "purchase", {
      displayLabel: "Unitemized order",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId,
    });
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: null,
    });
    const amazonProfile = await sha256Hex("amazon:amzn1.account.SYNTHETIC1234");
    const request = { action: "claim", version, amazonProfile } as const;
    expect(await send(request)).toMatchObject({
      claim: {
        automatic: true,
        target: {
          kind: "missing_order",
          accountIdentityDigest: amazonProfile,
          orderNumber: orderId,
        },
      },
    });
    expect(await send(request)).toMatchObject({ claim: null });
  });

  it("retains matching carrier evidence without changing shipments or money", async () => {
    const { db, vendor, account, send } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: "2026-12-15",
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await insert(db, "vendor", { name: "UPS" });
    const number = "1Z0000000000000000";
    const created = await recordShipmentEvidence(
      db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: "parcel",
          capturedAt: "2026-12-14T18:00:00Z",
          content: "Synthetic pickup " + number,
        },
        purchaseId: parseShortcodeFor("purchase", buy.shortcode),
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: number,
            distinctPackageEvidence: null,
            carrierId: parseShortcodeFor("vendor", carrier.shortcode),
            carrierName: "UPS",
            trackingNumber: number,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "scan",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "instant", value: "2026-12-14T17:00:00Z" },
                rawStatus: "Synthetic pickup",
                location: null,
                carrierId: null,
                carrierName: "UPS",
                trackingNumber: number,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: null,
    });
    expect(
      await send({ action: "claim", version, carriers: ["usps"] }),
    ).toMatchObject({ claim: null });
    const got = await send({ action: "claim", version, carriers: ["ups"] });
    expect(got).toMatchObject({ claim: { automatic: true } });
    expect(
      await send({
        action: "approve",
        version,
        approval: {
          kind: "carrier_tracking",
          shipment: parseShortcodeFor("shipment", created.shipmentIds[0]!),
          carrier: "ups",
        },
      }),
    ).toMatchObject({ state: "waiting" });
    if (
      got.action !== "claim" ||
      !got.claim ||
      got.claim.target.kind !== "carrier_tracking"
    )
      throw new Error("Expected carrier claim");
    const { run: runCode, lease, target } = got.claim;
    const result = {
      kind: "carrier_tracking",
      finalUrl: browserEvidenceDestination(target)!.href,
      status: "delivered",
      trackingNumber: "1Z0000000000000000",
    } as const;
    expect(
      await send({
        action: "report",
        version,
        run: runCode,
        lease,
        result: { ...result, trackingNumber: "1Z0000000000000001" },
      }),
    ).toMatchObject({ accepted: false });
    expect(
      await send({ action: "report", version, run: runCode, lease, result }),
    ).toMatchObject({ accepted: true });
    expect(
      await send({ action: "preview", version, run: runCode }),
    ).toMatchObject({
      preview: {
        state: "finished",
        result: { kind: "carrier_tracking", status: "delivered" },
      },
    });
    expect(await repositoryQueries(db).select().from(purchase)).toHaveLength(1);
    expect(await repositoryQueries(db).select().from(expense)).toHaveLength(0);
  });
});
