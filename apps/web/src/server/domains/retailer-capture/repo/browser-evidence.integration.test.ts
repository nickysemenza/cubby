import {
  BROWSER_EVIDENCE_LEASE_MS,
  browserEvidenceDestination,
  type BrowserEvidenceApproval,
  type BrowserEvidenceRequest,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase } from "~/server/db/schema";

import { handleBrowserEvidence } from "./browser-evidence";
import {
  GrantFenceError,
  resolveBrowserInstance,
  revokeMemberGrant,
} from "./grants";

const now = new Date("2026-12-15T18:00:00Z"); // 10am Pacific
const version = 1;
const orderNumber = "12-34567-89012";

describe("browser evidence acquisition", () => {
  const ctx = withTestDb();

  async function setup() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Browser Member",
    });
    const vendor = await insert(db, "vendor", {
      name: "Fixture retailer",
      browserDomains: ["ebay.com"],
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
      other,
      approval,
      send,
    };
  }

  it("shares one quiet case, leases only to the approved profile, and resumes after every verified page", async () => {
    const { db, other, approval, send } = await setup();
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
      await send(
        { action: "claim", version },
        new Date("2026-12-16T08:00:00Z"),
      ),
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
      if (page === 1) {
        expect(
          await send({
            action: "report",
            version,
            run: claim.run,
            lease: claim.lease,
            result: { ...observation, accountIdentityDigest: "a".repeat(64) },
          }),
        ).toMatchObject({ accepted: false });
      }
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
    const { db, actor, primary, approval, send } = await setup();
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

    await insert(db, "purchase", {
      name: "Fixture order",
      date: "2026-12-15",
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: orderNumber,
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

  it("retains matching carrier evidence without changing shipments or money", async () => {
    const { db, vendor, account, send } = await setup();
    const buy = await insert(db, "purchase", {
      name: "Fixture order",
      date: "2026-12-15",
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await insert(db, "vendor", { name: "UPS" });
    const shipment = await insert(db, "shipment", {
      name: "Fixture package",
      purchaseId: buy.id,
      carrierId: carrier.id,
      trackingNumber: "1Z0000000000000000",
    });
    const approval = {
      kind: "carrier_tracking",
      shipment: parseShortcodeFor("shipment", shipment.shortcode),
      carrier: "ups",
    } as const;
    expect(await send({ action: "approve", version, approval })).toMatchObject({
      state: "waiting",
    });
    const got = await send({ action: "claim", version });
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
