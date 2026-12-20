import {
  BROWSER_EVIDENCE_LEASE_MS,
  browserEvidenceDestination,
  type BrowserEvidenceApproval,
  type BrowserEvidenceRequest,
} from "@cubby/schemas/browser-repair";
import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { settleMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { readRun } from "~/domains/run/server/repo/run";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  admissionClockOffset,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { account as connectedAccount } from "~/server/db/auth.schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  aiUsage,
  email,
  expense,
  purchase,
  run,
  shipment,
  shopOrder,
  vendor as vendorTable,
} from "~/server/db/schema";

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

  it("checks only the selected enrollment even with a manual lease waiting", async () => {
    const { db, vendor, account, approval, send: dispatch } = await setup();
    const midnight = at("2026-12-16T08:00:00Z");
    const send = (request: BrowserEvidenceRequest) =>
      dispatch(request, midnight);
    const profile = {
      vendorAccount: approval.vendorAccount,
      accountIdentityDigest: await sha256Hex("studio buyer"),
      history: {
        origin: "https://www.ebay.com",
        key: await sha256Hex("history"),
      },
    };
    const request = {
      action: "claim",
      version,
      checkHistory: profile,
    } as const;
    const manual = await send({ action: "approve", version, approval });
    expect(manual).toMatchObject({ state: "waiting" });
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
        target: { ...profile, orderNumber: "SO-4567" },
      },
    });
    if (
      first.action !== "claim" ||
      !first.claim ||
      manual.action !== "approve" ||
      !manual.run
    )
      throw new Error("Missing enrolled or manual Run");
    const { run, lease } = first.claim;
    expect(await send({ action: "check", version, run, lease })).toMatchObject({
      accepted: true,
    });
    expect(
      await send({
        action: "report",
        version,
        run,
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
    for (const checkHistory of [
      { ...profile, resume: manual.run },
      {
        ...profile,
        resume: run,
        history: { ...profile.history, key: await sha256Hex("changed") },
      },
      {
        ...profile,
        resume: run,
        accountIdentityDigest: approval.accountIdentityDigest,
      },
    ]) {
      expect(await send({ ...request, checkHistory })).toMatchObject({
        claim: null,
      });
    }
    expect(
      await send({ ...request, checkHistory: { ...profile, resume: run } }),
    ).toMatchObject({
      claim: { run, target: { ...profile, page: 2 } },
    });
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: { target: { orderNumber } },
    });
  });

  it("requires the current store bookmark on shared origins at discovery and report", async () => {
    const { db, vendor, account, approval, send } = await setup("square.site");
    const origin = "https://www.square.site";
    const index = origin + "/store-a/account/orders";
    const other = origin + "/store-b/account/orders";
    const profile = {
      vendorAccount: approval.vendorAccount,
      accountIdentityDigest: await sha256Hex("synthetic shared customer"),
      history: { origin, key: await sha256Hex(index) },
    };
    const request = { action: "claim", version } as const;
    const bookmark = (ordersListUrl: string) =>
      repositoryQueries(db)
        .update(vendorTable)
        .set({
          agentHints: {
            ordersListUrl,
            pagination: null,
            orderLinkPattern: null,
            notes: [],
          },
        })
        .where(eq(vendorTable.id, vendor.id));
    await insert(db, "purchase", {
      displayLabel: "Synthetic supplies",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: "SO-4567",
    });
    expect(await send({ ...request, histories: [profile] })).toMatchObject({
      claim: null,
    });
    await bookmark(other);
    expect(
      await send({ action: "claim", version, checkHistory: profile }),
    ).toMatchObject({ claim: null });
    await bookmark("https://square.site/store-a/account/orders");
    expect(
      await send({
        ...request,
        histories: [
          {
            ...profile,
            history: {
              origin,
              key: await sha256Hex(
                "https://square.site/store-a/account/orders",
              ),
            },
          },
        ],
      }),
    ).toMatchObject({ claim: null });
    await bookmark(index);
    const found = await send({ ...request, histories: [profile] });
    if (found.action !== "claim" || !found.claim)
      throw new Error("Missing shared history claim");
    expect(found.claim.target).toMatchObject({
      ...profile,
      orderNumber: "SO-4567",
    });
    await bookmark(other);
    expect(
      await send({
        action: "report",
        version,
        run: found.claim.run,
        lease: found.claim.lease,
        result: {
          kind: "missing_order",
          finalUrl: origin + "/",
          orderFound: false,
          hasNextPage: false,
          accountIdentityDigest: profile.accountIdentityDigest,
        },
      }),
    ).toMatchObject({ accepted: false });
  });

  it("follows only the next observed history page for a matching account, grant and origin", async () => {
    const { db, vendor, account, send, approval } =
      await setup("studio.example");
    const origin = "https://studio.example";
    const history = { origin, key: await sha256Hex(origin + "/ledger") };
    const profile = {
      history,
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: await sha256Hex("synthetic studio buyer"),
    };
    const request = { action: "claim", version, histories: [profile] } as const;
    const orderId = "SO-4567";
    await insert(db, "purchase", {
      displayLabel: "Synthetic supplies",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId,
    });
    expect(
      await send({
        ...request,
        histories: [
          {
            ...profile,
            history: { ...history, origin: "https://unrelated.example" },
          },
        ],
      }),
    ).toMatchObject({ claim: null });
    const first = await send({ ...request, histories: [profile] });
    if (
      first.action !== "claim" ||
      !first.claim ||
      first.claim.target.kind !== "missing_order"
    )
      throw new Error("Missing generic history claim");
    const { target, run, lease } = first.claim;
    expect(target).toMatchObject({ ...profile, orderNumber: orderId, page: 1 });
    expect(browserEvidenceDestination(target)?.href).toBe(origin + "/");
    const report = (nextPage?: number, finalUrl = origin + "/") =>
      send({
        action: "report",
        version,
        run,
        lease,
        result: {
          kind: "missing_order",
          finalUrl,
          orderFound: false,
          hasNextPage: true,
          accountIdentityDigest: profile.accountIdentityDigest,
          nextPage,
        },
      });
    for (const page of [undefined, 1, 3])
      expect(await report(page)).toMatchObject({ accepted: false });
    expect(await report(2, origin + "/ledger/private")).toMatchObject({
      accepted: false,
    });
    expect(await report(2)).toMatchObject({ accepted: true });
    const drain = { action: "claim", version, pendingOnly: true } as const;
    expect(
      await send({ ...drain, amazonProfile: profile.accountIdentityDigest }),
    ).toMatchObject({ claim: null });
    for (const wrong of [
      { ...profile, history: { ...history, key: await sha256Hex("other") } },
      { ...profile, accountIdentityDigest: approval.accountIdentityDigest },
    ]) {
      expect(await send({ ...drain, histories: [wrong] })).toMatchObject({
        claim: null,
      });
    }
    const second = await send({ ...drain, histories: [profile] });
    if (second.action !== "claim" || !second.claim)
      throw new Error("Lost continuation");
    expect(second.claim.run).toBe(run);
    expect(second.claim.target).toMatchObject({ page: 2, history });
    expect(
      await send({
        action: "report",
        version,
        run,
        lease: second.claim.lease,
        result: {
          kind: "missing_order",
          finalUrl: origin + "/",
          orderFound: true,
          hasNextPage: false,
          accountIdentityDigest: profile.accountIdentityDigest,
        },
      }),
    ).toMatchObject({ accepted: true });
    expect(await send({ ...request, histories: [profile] })).toMatchObject({
      claim: null,
    });
  });

  it("replaces an enrolled history lease when a manual check needs a different route", async () => {
    const { db, vendor, account, approval, send } = await setup();
    await insert(db, "purchase", {
      displayLabel: "Synthetic replacement",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: orderNumber,
    });
    const first = await send({
      action: "claim",
      version,
      histories: [
        {
          vendorAccount: approval.vendorAccount,
          accountIdentityDigest: approval.accountIdentityDigest,
          history: {
            origin: "https://www.ebay.com",
            key: await sha256Hex("local path"),
          },
        },
      ],
    });
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected enrolled history");
    const manual = await send({ action: "approve", version, approval });
    if (manual.action !== "approve" || !manual.run)
      throw new Error("Missing manual successor");
    expect(manual.run).not.toBe(first.claim.run);
    expect(
      await send({
        action: "check",
        version,
        run: first.claim.run,
        lease: first.claim.lease,
      }),
    ).toMatchObject({ accepted: false });
    expect(await send({ action: "claim", version })).toMatchObject({
      claim: { run: manual.run },
    });
  });

  it("shares one quiet case, leases only to the approved profile, and resumes after every verified page", async () => {
    const { db, actor, other, approval, send: request } = await setup();
    const now = at("2026-12-16T08:00:00Z"); // Midnight. Explicit checks still run.
    const send = (input: BrowserEvidenceRequest) => request(input, now);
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
    const owner = buildActorContext(actor.userId);
    const hint = (await readRun(db, first.run, { actor: owner }))?.outcomeLine;
    expect(hint).toBe("Order ending in 9012 · Found in order history");
    const code = first.run;
    for (const viewer of [
      undefined,
      buildActorContext(actor.userId, "mcp"),
      { ...owner, userId: crypto.randomUUID() as typeof owner.userId },
    ]) {
      expect(
        (await readRun(db, code, viewer ? { actor: viewer } : undefined))
          ?.outcomeLine,
      ).not.toContain("9012");
    }
    const retry = await send({ action: "approve", version, approval });
    expect(retry).toMatchObject({ state: "waiting", run: expect.any(String) });
    expect(retry).not.toMatchObject({ run: first.run });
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

  async function missingOrder() {
    const { db, party, actor, send, account, vendor } =
      await setup("amazon.com");
    const q = repositoryQueries(db);
    const orderId = "123-1234567-1234567";
    const mail = await retainedMailFixture(db, {
      ledgerPartyId: party.id,
      messageId: "missing-order",
      checksum: "a".repeat(64),
      receivedAt: new Date(),
      subject: "Order " + orderId,
      bodyText: "Order " + orderId + " shipped.",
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
    const request = {
      action: "claim",
      version,
      amazonProfile: await sha256Hex("amazon:amzn1.account.SYNTHETIC1234"),
    } as const;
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
    const approval: BrowserEvidenceApproval = {
      kind: "missing_order",
      orderNumber: orderId,
      accountIdentityDigest: request.amazonProfile,
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
    };
    return { db, q, mail, send, orderId, request, approval, vendor, account };
  }

  it("prioritizes a shipped mail wait over an unshipped order without authorizing parcel-only reads", async () => {
    const { db, send, orderId, request, account, vendor } =
      await missingOrder();
    await insert(db, "shipment", {
      name: "Parcel",
      purpose: "incoming",
      orderId,
    });
    await insert(db, "shipment", {
      name: "Unverified",
      purpose: "incoming",
      orderId: "444-1111111-2222222",
    });
    await insert(db, "purchase", {
      displayLabel: "Unitemized",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId: "234-2222222-3333333",
    });
    expect(await send(request)).toMatchObject({
      claim: {
        automatic: true,
        target: { kind: "missing_order", orderNumber: orderId },
      },
    });
  });

  it("drains an authorized lease without discovering new work or borrowing another profile", async () => {
    const { send, request } = await missingOrder();
    const drain = { ...request, pendingOnly: true } as const;
    expect(await send(drain)).toMatchObject({ claim: null });
    const first = await send(request);
    if (first.action !== "claim" || !first.claim)
      throw new Error("No initial claim");
    const retryAt = at("2026-12-15T18:06:00Z");
    expect(
      await send({ ...drain, amazonProfile: "b".repeat(64) }, retryAt),
    ).toMatchObject({ claim: null });
    const next = await send(drain, retryAt);
    expect(next).toMatchObject({
      claim: { run: first.claim.run, automatic: true },
    });
    if (next.action !== "claim" || !next.claim) throw new Error("No retry");
    expect(next.claim.lease).not.toBe(first.claim.lease);
  });

  it("resumes a locally paused order only with its original scope and finite attempt budget", async () => {
    const { send, request } = await missingOrder();
    const initial = await send(request);
    if (initial.action !== "claim" || !initial.claim)
      throw new Error("Missing order");
    const code = initial.claim.run;
    let lease = initial.claim.lease;
    for (const [minute, next, reason] of [
      ["00", "05", "challenge"],
      ["05", "15", "identity"],
      ["15", "30", "permission"],
    ] as const) {
      const now = at(`2026-12-15T18:${minute}:00Z`);
      const report = {
        action: "report",
        version,
        run: code,
        lease,
        profilePaused: true,
        result: { kind: "refused", reason },
      } as const;
      const ack = await send(report, now);
      expect(ack).toMatchObject({ accepted: true });
      expect(ack.action === "report" ? ack.retryAfter : null).toBe(
        next === "30"
          ? undefined
          : at(`2026-12-15T18:${next}:00Z`).toISOString(),
      );
      expect(await send(report, now)).toMatchObject({ accepted: false });
      expect(await send(request, now)).toMatchObject({ claim: null });
      const later = at(`2026-12-15T18:${next}:00Z`);
      expect(
        await send({ action: "claim", version, pendingOnly: true }, later),
      ).toMatchObject({ claim: null });
      expect(
        await send({ ...request, amazonProfile: "a".repeat(64) }, later),
      ).toMatchObject({ claim: null });
      const resumed = await send({ ...request, pendingOnly: true }, later);
      expect(resumed).toMatchObject({
        claim:
          next === "30" ? null : { run: code, target: initial.claim.target },
      });
      if (next === "30") break;
      if (resumed.action !== "claim" || !resumed.claim)
        throw new Error("Missing resumed claim");
      expect(resumed.claim.lease).not.toBe(lease);
      lease = resumed.claim.lease;
    }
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
    // Its format must not redirect this order to a different store.
    await order(second.id, orderNumber);
    const secondClaim = await send(poll);
    expect(secondClaim).toMatchObject({
      claim: { target: { ...profiles[1], orderNumber } },
    });
    expect(secondClaim).not.toHaveProperty("busy");
    expect(await send(poll)).toMatchObject({ claim: null, busy: true });
  });

  it("leases only one job per scope across overlapping polls", async () => {
    const { db, send, approval, now } = await setup();
    const queued = [];
    for (const [index, order] of [
      orderNumber,
      "12-34567-89013",
      "12-34567-89014",
    ].entries()) {
      const approved = await send(
        {
          action: "approve",
          version,
          approval: {
            ...approval,
            orderNumber: order,
            accountIdentityDigest:
              index < 2 ? approval.accountIdentityDigest : "b".repeat(64),
          },
        },
        new Date(now.getTime() + index),
      );
      if (approved.action !== "approve" || !approved.run)
        throw new Error("Fixture approval failed");
      queued.push(approved.run);
    }
    const poll = { action: "claim", version, pendingOnly: true } as const;
    const pollTime = new Date(now.getTime() + 100);
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => send(poll, pollTime)),
    );
    const leased = responses.flatMap((response) =>
      response.action === "claim" && response.claim ? [response.claim.run] : [],
    );
    expect(leased).toHaveLength(2);
    const sameScope = queued.slice(0, 2);
    const active = sameScope.find((code) => leased.includes(code));
    const blocked = sameScope.find((code) => !leased.includes(code));
    if (!active || !blocked)
      throw new Error("Expected exactly one shared lease");
    expect(leased).toContain(queued[2]);
    expect(await send(poll, pollTime)).toMatchObject({ claim: null });

    const [row] = await repositoryQueries(db)
      .select({ input: run.input })
      .from(run)
      .where(eq(run.shortcode, blocked));
    expect(row?.input).toMatchObject({ attempts: 0, leaseUntil: null });

    expect(
      await send({ action: "cancel", version, run: active }, pollTime),
    ).toMatchObject({ accepted: true });
    expect(await send(poll, pollTime)).toMatchObject({
      claim: { run: blocked },
    });
  });

  it("leaves unattended orders asleep on a manual overnight wake", async () => {
    const { send, request } = await missingOrder();
    const night = at("2026-12-16T07:00:00Z");
    expect(await send(request, night)).toMatchObject({ claim: null });
    const first = await send(request, new Date(night.getTime() - 1000));
    if (first.action !== "claim" || !first.claim?.automatic)
      throw new Error("Missing automatic claim");
    const { run, lease } = first.claim;
    expect(
      await send({ action: "check", version, run, lease }, night),
    ).toMatchObject({ accepted: false });
    expect(
      await send(
        request,
        new Date(night.getTime() + BROWSER_EVIDENCE_LEASE_MS),
      ),
    ).toMatchObject({ claim: null });
  });

  it("uses verified sender attribution for inferred waits and rejects late results after mailbox withdrawal", async () => {
    const { db, q, mail, send, orderId, request } = await missingOrder();
    const response = await send(request);
    expect(response).toMatchObject({
      claim: {
        automatic: true,
        target: { kind: "missing_order", orderNumber: orderId },
      },
    });
    if (response.action !== "claim" || !response.claim)
      throw new Error("Missing claim");
    const { run: code, lease, target } = response.claim;
    expect(await send(request)).toMatchObject({ claim: null });
    const { report } = await repositoryTransactionDatabase(db, async (tx) => {
      await setMailImport(tx, { mailboxId: mail.mailboxId, enabled: false });
      const [holder] = await repositoryQueries(tx)
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(email)
        .limit(1);
      if (!holder) throw new Error("No synthetic mailbox");
      const report = send({
        action: "report",
        version,
        run: code,
        lease,
        result: {
          kind: "missing_order",
          orderFound: true,
          hasNextPage: false,
          accountIdentityDigest: request.amazonProfile,
          finalUrl: browserEvidenceDestination(target)!.href,
        },
      });
      // Prove the report waits for revocation to commit, without sleeping.
      await expect
        .poll(
          async () => {
            const [row] = await q
              .select({
                waiting: sql<boolean>`EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${holder.pid}::int = ANY(pg_blocking_pids(pid)))`,
              })
              .from(email)
              .limit(1);
            return row?.waiting;
          },
          { timeout: 15000 },
        )
        .toBe(true);
      return { report };
    });
    expect(await report).toMatchObject({ accepted: false });
    expect(await q.select().from(purchase)).toEqual([]);
  });

  it("retains only a balanced preview for the claimed order without creating a purchase", async () => {
    const { send, request, orderId, q } = await missingOrder();
    const response = await send(request);
    if (response.action !== "claim" || !response.claim)
      throw new Error("Missing lookup");
    const { run: code, lease, target } = response.claim;
    const receipt = {
      orderNumber: orderId,
      currency: "USD" as const,
      totalMinor: 2670,
      chargesMinor: { tax: 100, shipping: 250, fee: 50, discount: 200 },
      lines: [{ title: "Fixture Kettle", quantity: 2, unitMinor: 1235 }],
    };
    const report = {
      action: "report",
      version,
      run: code,
      lease,
      result: {
        kind: "missing_order",
        orderFound: true,
        hasNextPage: false,
        accountIdentityDigest: request.amazonProfile,
        finalUrl: browserEvidenceDestination(target)!.href,
        receipt,
      },
    } as const;
    for (const invalid of [
      { ...receipt, totalMinor: 2669 },
      { ...receipt, totalMinor: 2470 },
      { ...receipt, orderNumber: "123-1111111-1111111" },
    ]) {
      expect(
        await send({
          ...report,
          result: { ...report.result, receipt: invalid },
        }),
      ).toMatchObject({ accepted: false });
    }
    expect(await send(report)).toMatchObject({ accepted: true });
    expect(await send(report)).toMatchObject({ accepted: false });
    expect(await send({ action: "preview", version, run: code })).toMatchObject(
      {
        preview: {
          state: "finished",
          result: { kind: "missing_order", receipt },
        },
      },
    );
    expect(
      await q
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.orderId, orderId)),
    ).toHaveLength(0);
  });

  it("shares an active lookup with its owner and permits a manual retry after a miss", async () => {
    const { send, request, approval } = await missingOrder();
    const response = await send(request);
    if (response.action !== "claim" || !response.claim)
      throw new Error("Missing lookup");
    const { run: code, lease, target } = response.claim;
    const approve = { action: "approve", version, approval } as const;
    expect(await send(approve)).toMatchObject({ state: "waiting", run: code });
    expect(
      await send({
        action: "report",
        version,
        run: code,
        lease,
        result: {
          kind: "missing_order",
          orderFound: false,
          hasNextPage: false,
          accountIdentityDigest: request.amazonProfile,
          finalUrl: browserEvidenceDestination(target)!.href,
        },
      }),
    ).toMatchObject({ accepted: true });
    const retry = await send(approve);
    expect(retry).toMatchObject({ state: "waiting", run: expect.any(String) });
    if (retry.action !== "approve" || !retry.run)
      throw new Error("Missing manual retry");
    expect(retry.run).not.toBe(code);
    expect(
      await send({ action: "cancel", version, run: retry.run }),
    ).toMatchObject({ accepted: true });
    expect(await send(request)).toMatchObject({ claim: null });
  });

  it("exhausts a transient history once per source and follows new purchase evidence on the same profile", async () => {
    const { db, q, vendor, account, send, request, orderId } =
      await missingOrder();
    const first = await send(request);
    if (first.action !== "claim" || !first.claim)
      throw new Error("Missing history claim");
    const code = first.claim.run;
    const drain = { ...request, pendingOnly: true } as const;
    let lease = first.claim.lease;
    for (const [minute, next] of [
      ["00", "05"],
      ["05", "15"],
      ["15", "30"],
    ] as const) {
      const now = at(`2026-12-15T18:${minute}:00Z`);
      expect(
        await send(
          {
            action: "report",
            version,
            run: code,
            lease,
            result: { kind: "refused", reason: "unavailable" },
          },
          now,
        ),
      ).toMatchObject({ accepted: true });
      expect(await send(drain, now)).toMatchObject({ claim: null });
      const retry = await send(drain, at(`2026-12-15T18:${next}:01Z`));
      expect(retry).toMatchObject({
        claim: next === "30" ? null : { run: code },
      });
      if (next === "30") break;
      if (retry.action !== "claim" || !retry.claim)
        throw new Error("Missing retry");
      expect(retry.claim.lease).not.toBe(lease);
      lease = retry.claim.lease;
    }
    const later = at("2026-12-15T19:00:00Z");
    expect(await send(request, later)).toMatchObject({ claim: null });
    const added = await insert(db, "purchase", {
      displayLabel: "New unitemized order",
      date: new Date().toISOString().slice(0, 10),
      vendorId: vendor.id,
      vendorAccountId: account.id,
      orderId,
    });
    expect(
      await send({ ...request, amazonProfile: "b".repeat(64) }, later),
    ).toMatchObject({ claim: null });
    const successor = await send(request, later);
    if (successor.action !== "claim" || !successor.claim)
      throw new Error("Expected fresh purchase check");
    expect(successor.claim.run).not.toBe(code);
    const [prior] = await q.select().from(run).where(eq(run.shortcode, code));
    const [next] = await q
      .select()
      .from(run)
      .where(eq(run.shortcode, successor.claim.run));
    expect(prior).toMatchObject({ status: "failed", clientKey: null });
    expect(next).toMatchObject({
      predecessorRunId: prior!.id,
      input: { attempts: 1 },
    });
    expect(await send(request, later)).toMatchObject({ claim: null });
    // Reverting to the original mail wait cannot grant another budget.
    let current = successor.claim;
    for (const minute of [0, 6, 17]) {
      const time = new Date(later.getTime() + minute * 60000);
      if (minute) {
        const resumed = await send(drain, time);
        if (resumed.action !== "claim" || !resumed.claim)
          throw new Error("Expected purchase retry");
        current = resumed.claim;
      }
      expect(
        await send(
          {
            action: "report",
            version,
            run: current.run,
            lease: current.lease,
            result: { kind: "refused", reason: "timeout" },
          },
          time,
        ),
      ).toMatchObject({ accepted: true });
    }
    await q
      .update(purchase)
      .set({ orderId: null })
      .where(eq(purchase.id, added.id));
    expect(await send(request, at("2026-12-15T20:00:00Z"))).toMatchObject({
      claim: null,
    });
  });

  it("does not retry a refused mail lookup by alternating enrolled profiles", async () => {
    const { send, request } = await missingOrder();
    const response = await send(request);
    if (response.action !== "claim" || !response.claim)
      throw new Error("Missing lookup");
    const { run: code, lease } = response.claim;
    expect(
      await send({
        action: "report",
        version,
        run: code,
        lease,
        result: { kind: "refused", reason: "identity" },
      }),
    ).toMatchObject({ accepted: true });
    expect(
      await send({ ...request, amazonProfile: "a".repeat(64) }),
    ).toMatchObject({ claim: null });
    expect(await send(request)).toMatchObject({ claim: null });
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

  function parcelFixture(
    db: typeof ctx.db,
    buy: { shortcode: string },
    carrier: { shortcode: string },
    carrierName = "UPS",
  ) {
    return (
      numbers: string[],
      delivered: boolean,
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
            carrierName,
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
                carrierName,
                trackingNumber: number,
              },
            ],
          })),
        },
        ctx.actor,
      );
  }
  it.each(["unavailable", "redirect"] as const)(
    "checks saved links on the owned Shop order and retries %s on the canonical route",
    async (reason) => {
      const { db, vendor, account, send, party, now, primary } = await setup();
      const buy = await insert(db, "purchase", {
        displayLabel: "Fixture order",
        // A current carrier scan still qualifies an older order.
        date: shiftPlainDate(householdLocalDate(), -120),
        vendorId: vendor.id,
        vendorAccountId: account.id,
      });
      const carrier = await insert(db, "vendor", { name: "UPS" });
      const number = "1Z0000000000000000";
      const recordParcels = parcelFixture(db, buy, carrier);
      await recordParcels([number], false);
      const paths = reason === "redirect";
      const url =
        "https://www.ups.com/tracking" + (paths ? "/" : "?number=") + number;
      const payload = (tracking_url: string) => ({
        fulfillment: { events: [{ tracking_number: number, tracking_url }] },
      });
      const source = await insert(db, "shopOrder", {
        ledgerPartyId: party.id,
        linkedPurchaseId: buy.id,
        source: "shopify",
        shopOrderId: "source-fixture",
        displayName: "Synthetic shipment",
        rawPayload: payload(url),
      });
      const other = await insert(db, "ledgerParty", {
        name: "Separate buyer",
        kind: "guest",
      });
      await insert(db, "shopOrder", {
        ledgerPartyId: other.id,
        linkedPurchaseId: buy.id,
        source: "shopify",
        shopOrderId: "foreign-fixture",
        displayName: "Unrelated shipment",
        rawPayload: payload("https://www.ups.com/tracking?code=" + number),
      });
      const got = await send({
        action: "claim",
        version,
        carriers: ["ups"],
        parcelLinks: paths ? "paths" : true,
      });
      if (got.action !== "claim" || !got.claim)
        throw new Error("Expected carrier claim");
      expect(browserEvidenceDestination(got.claim.target)?.href).toBe(url);
      const check: BrowserEvidenceRequest = {
        action: "check" as const,
        version,
        run: got.claim.run,
        lease: got.claim.lease,
      };
      const [saved] = await repositoryQueries(db)
        .select({ dispatch: run.dispatchEventId })
        .from(run)
        .where(eq(run.shortcode, check.run));
      if (!saved?.dispatch) throw new Error("Missing dispatch");
      expect((await loadRunDetail(db, check.run)).dispatch.eventId).toBeNull();
      expect(saved.dispatch).not.toEqual(check.lease);
      expect(await send({ ...check, lease: saved.dispatch })).toMatchObject({
        accepted: false,
      });
      expect(
        await send({ ...check, lease: crypto.randomUUID() }),
      ).toMatchObject({
        accepted: false,
      });
      expect(await send(check)).toMatchObject({ accepted: true });
      await repositoryQueries(db)
        .update(shopOrder)
        .set({ rawPayload: { tracking_number: number, tracking_url: url } })
        .where(eq(shopOrder.id, source.id));
      expect(await send(check)).toMatchObject({ accepted: true });
      await repositoryQueries(db)
        .update(shopOrder)
        .set({ rawPayload: payload(url + "&token=hidden") })
        .where(eq(shopOrder.id, source.id));
      expect(await send(check)).toMatchObject({ accepted: false });
      await repositoryQueries(db)
        .update(shopOrder)
        .set({ rawPayload: payload(url) })
        .where(eq(shopOrder.id, source.id));
      expect(
        await send({
          ...check,
          action: "report",
          result: { kind: "refused", reason },
        }),
      ).toMatchObject({ accepted: true });
      const retry = await send(
        {
          action: "claim",
          version,
          carriers: ["ups"],
          pendingOnly: true,
          parcelLinks: paths ? "paths" : true,
        },
        new Date(now.getTime() + 301000),
      );
      if (retry.action !== "claim" || !retry.claim)
        throw new Error("Expected canonical retry");
      expect(retry.claim.run).toEqual(check.run);
      expect(retry.claim.target).not.toHaveProperty("sourceUrl");
      expect(browserEvidenceDestination(retry.claim.target)?.href).toEqual(
        "https://www.ups.com/track?tracknum=" + number,
      );
      const [canonical] = await repositoryQueries(db)
        .select({ dispatch: run.dispatchEventId })
        .from(run)
        .where(eq(run.shortcode, check.run));
      if (!canonical?.dispatch) throw new Error("Missing retry dispatch");
      const later = new Date(now.getTime() + 302000);
      expect(
        await send({ ...check, lease: canonical.dispatch }, later),
      ).toMatchObject({ accepted: false });
      expect(
        await send({ ...check, lease: retry.claim.lease }, later),
      ).toMatchObject({ accepted: true });
      expect(
        await send(
          {
            ...check,
            action: "report",
            lease: retry.claim.lease,
            result: { kind: "refused", reason: "challenge" },
          },
          later,
        ),
      ).toMatchObject({ accepted: true });
      const overnight = at("2026-12-16T07:00:00Z");
      const resume = (time: Date) =>
        handleBrowserEvidence(
          db,
          primary,
          {
            action: "claim",
            version,
            carriers: ["ups"],
            parcelLinks: paths ? "paths" : true,
            resumeParcel: check.run,
          },
          time,
          true,
        );
      // A sibling visit just before quiet hours must not consume
      // the member's retry before Chrome can actually claim it.
      await recordParcels(["1Z4444444444444444"], false);
      const sibling = await send(
        { action: "claim", version, carriers: ["ups"] },
        new Date(overnight.getTime() - 30_000),
      );
      if (sibling.action !== "claim" || !sibling.claim)
        throw new Error("Expected sibling lease");
      expect(sibling.claim.target).toMatchObject({
        trackingNumber: "1Z4444444444444444",
      });
      expect(
        await resume(new Date(overnight.getTime() - 15_000)),
      ).toMatchObject({ claim: null });
      expect(
        await send(
          {
            action: "report",
            version,
            run: sibling.claim.run,
            lease: sibling.claim.lease,
            result: { kind: "refused", reason: "redirect" },
          },
          new Date(overnight.getTime() - 1_000),
        ),
      ).toMatchObject({ accepted: true });
      const selected = await resume(overnight);
      if (selected.action !== "claim" || !selected.claim)
        throw new Error("Expected explicit parcel lease");
      expect(selected.claim.target).toMatchObject({ sourceUrl: url });
      const selectedCheck = {
        ...check,
        run: selected.claim.run,
        lease: selected.claim.lease,
      };
      expect(await send(selectedCheck, overnight)).toMatchObject({
        accepted: true,
      });
      await repositoryQueries(db)
        .update(shopOrder)
        .set({ rawPayload: payload(url + "&token=hidden") })
        .where(eq(shopOrder.id, source.id));
      expect(await send(selectedCheck, overnight)).toMatchObject({
        accepted: false,
      });
    },
  );
  it("refuses mixed postal evidence before review and accepts the same lease with one grouped ID", async () => {
    const { db, vendor, account, primary, now } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: householdLocalDate(),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await insert(db, "vendor", { name: "USPS" });
    const trackingNumber = "AA123456789US";
    await parcelFixture(db, buy, carrier, "USPS")([trackingNumber], false);
    const got = await handleBrowserEvidence(
      db,
      primary,
      { action: "claim", version, carriers: ["usps"] },
      now,
      true,
    );
    if (got.action !== "claim" || !got.claim)
      throw new Error("Missing postal claim");
    const { run, lease, target } = got.claim;
    expect(target).toMatchObject({ carrier: "usps", trackingNumber });
    const numberQuote = "AA 123 456 789 US";
    let reviews = 0;
    const report = (excerpt: string) =>
      handleBrowserEvidence(
        db,
        primary,
        {
          action: "report",
          version,
          run,
          lease,
          result: {
            kind: "parcel_page",
            finalUrl: browserEvidenceDestination(target)!.origin,
            trackingNumber,
            excerpt,
          },
        },
        now,
        true,
        async () => {
          reviews++;
          return {
            numberQuote,
            statusQuote: "In transit",
            status: "in_transit",
          };
        },
      );
    const single = numberQuote + "\nIn transit";
    expect(await report(single + "\nBB123456789CA")).toMatchObject({
      accepted: false,
    });
    expect(reviews).toBe(0);
    expect(await report(single)).toMatchObject({
      accepted: true,
      verifiedStatus: "in_transit",
    });
    expect(reviews).toBe(1);

    // A verified claim cools down only that parcel. A pending-only poll
    // cannot discover the next eligible one, even on the same carrier.
    const nextNumber = "BB123456789CA";
    await parcelFixture(db, buy, carrier, "USPS")([nextNumber], false);
    const poll = (pendingOnly: boolean, paths = true) =>
      handleBrowserEvidence(
        db,
        primary,
        {
          action: "claim",
          version,
          carriers: ["usps"],
          parcelLinks: paths ? "paths" : true,
          ...(pendingOnly && { pendingOnly: true as const }),
        },
        now,
        true,
      );
    expect(await poll(false, false)).toMatchObject({ claim: null });
    expect(await poll(true)).toMatchObject({ claim: null });
    expect(await poll(false)).toMatchObject({
      claim: { target: { trackingNumber: nextNumber } },
    });
    expect(await poll(false)).toMatchObject({ claim: null });
  });

  it("retains matching carrier evidence without changing shipments or money", async () => {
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
    const carrier = await insert(db, "vendor", { name: "UPS" });
    const number = "1Z0000000000000000";
    const recordParcels = parcelFixture(db, buy, carrier);
    // Imported today, but the parcel last moved long before this tracking window.
    await recordParcels(
      ["1Z7777777777777777"],
      false,
      shiftPlainDate(householdLocalDate(), -90),
    );
    expect(
      await send({ action: "claim", version, carriers: ["ups"] }),
    ).toMatchObject({ claim: null });
    const created = await recordParcels([number], false);
    // An older row with a fresh scan remains eligible.
    await repositoryQueries(db)
      .update(shipment)
      .set({ createdAt: new Date("2000-01-01T00:00:00Z") })
      .where(eq(shipment.shortcode, created.shipmentIds[0]!));
    // Newer deliveries should not crowd an active parcel out of discovery.
    await recordParcels(
      Array.from(
        { length: 24 },
        (_, i) => "1Z" + String(i + 1).padStart(16, "0"),
      ),
      true,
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
      finalUrl: browserEvidenceDestination(target)!.origin,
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
    // An evidence Run has no durable coordinator. Its configured default
    // must not appear as the model that read the parcel.
    expect(await loadRunDetail(db, runCode)).toMatchObject({
      coordinatorModel: null,
      agentModelMs: 0,
    });
    const [saved] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, runCode));
    if (!saved) throw new Error("Missing evidence Run");
    const usage = {
      provider: "openai",
      model: "synthetic-reader",
      operation: "parcel-review",
      runId: saved.id,
      durationMs: 1250,
      transport: "gateway",
      feature: "parcel-review",
    } as const;
    await repositoryQueries(db)
      .insert(aiUsage)
      .values([
        usage,
        { ...usage, durationMs: 300 },
        {
          ...usage,
          feature: "run-summary",
          model: "synthetic-summary",
          durationMs: 400,
        },
      ]);
    expect(await loadRunDetail(db, runCode)).toMatchObject({
      coordinatorModel: usage.model,
      agentModelMs: 1550,
    });
    await repositoryQueries(db)
      .insert(aiUsage)
      .values({ ...usage, model: "synthetic-fallback" });
    expect(await loadRunDetail(db, runCode)).toMatchObject({
      coordinatorModel: null,
      agentModelMs: 2800,
    });
    // A package reclassified after claim must no longer be read automatically.
    const other = await recordParcels(["1Z9999999999999999"], false);
    const next = await send({ action: "claim", version, carriers: ["ups"] });
    if (next.action !== "claim" || !next.claim)
      throw new Error("Expected another parcel");
    await repositoryQueries(db)
      .update(shipment)
      .set({ purpose: "return" })
      .where(eq(shipment.shortcode, other.shipmentIds[0]!));
    expect(
      await send({
        action: "check",
        version,
        run: next.claim.run,
        lease: next.claim.lease,
      }),
    ).toMatchObject({ accepted: false });

    const review = (time: Date, carriers = true) =>
      handleBrowserEvidence(
        db,
        primary,
        carriers ? poll : { action: "claim", version },
        time,
        true,
      );
    // Only a parcel review can recover an old redirect refusal.
    const retryNumber = "1Z8888888888888888";
    await recordParcels([retryNumber], false);
    const poll: BrowserEvidenceRequest = {
      action: "claim",
      version,
      carriers: ["ups"],
    };
    const earlier = new Date(now.getTime() - BROWSER_EVIDENCE_LEASE_MS);
    const first = await send(poll, earlier);
    if (first.action !== "claim" || !first.claim)
      throw new Error("Expected first attempt");
    const redirect = (claim: { run: typeof runCode; lease: string }) =>
      send(
        {
          action: "report",
          version,
          run: claim.run,
          lease: claim.lease,
          result: { kind: "refused", reason: "redirect" },
        },
        earlier,
      );
    expect(await redirect(first.claim)).toMatchObject({ accepted: true });
    expect(await send(poll, earlier)).toMatchObject({ claim: null });
    expect(
      await handleBrowserEvidence(db, secondary, poll, earlier, true),
    ).toMatchObject({ claim: null });
    const retry = await handleBrowserEvidence(db, primary, poll, earlier, true);
    if (retry.action !== "claim" || !retry.claim)
      throw new Error("Expected redirect recovery");
    expect(retry.claim.run).not.toBe(first.claim.run);
    expect(retry.claim.target).toMatchObject({ trackingNumber: retryNumber });
    const restart = now;
    expect(await send(poll, restart)).toMatchObject({ claim: null });
    const resumed = await handleBrowserEvidence(
      db,
      primary,
      poll,
      restart,
      true,
    );
    if (resumed.action !== "claim" || !resumed.claim)
      throw new Error("Expected recovery lease");
    expect(resumed.claim.run).toBe(retry.claim.run);
    expect(resumed.claim.lease).not.toBe(retry.claim.lease);
    const reviewNumber = retryNumber;
    const parcelPage = (
      claim: { run: typeof runCode; lease: string },
      time: Date,
      status: "in_transit" | "delivered",
      statusQuote = "Carrier status",
      trackingNumber = reviewNumber,
    ) =>
      handleBrowserEvidence(
        db,
        primary,
        {
          action: "report",
          version,
          run: claim.run,
          lease: claim.lease,
          result: {
            kind: "parcel_page",
            finalUrl: result.finalUrl,
            trackingNumber,
            excerpt: `Parcel ${trackingNumber}\nCarrier status: ${status}`,
          },
        },
        time,
        true,
        async () => ({ numberQuote: trackingNumber, statusQuote, status }),
      );
    expect(
      await send({
        action: "report",
        version,
        run: resumed.claim.run,
        lease: resumed.claim.lease,
        result: {
          ...result,
          trackingNumber: reviewNumber,
          status: "in_transit",
        },
      }),
    ).toMatchObject({ accepted: false });
    expect(
      await parcelPage(resumed.claim, now, "in_transit", "in_transit", number),
    ).toMatchObject({ accepted: false });
    expect(
      await parcelPage(resumed.claim, now, "in_transit", "in_transit"),
    ).toMatchObject({ accepted: true, verifiedStatus: "in_transit" });

    expect(await review(at("2026-12-15T21:59:00Z"))).toMatchObject({
      claim: null,
    });
    const dueAt = at("2026-12-15T22:00:00Z");
    const due = await review(dueAt);
    if (due.action !== "claim" || !due.claim)
      throw new Error("Expected parcel review after transit cooldown");
    expect(due.claim.run).not.toBe(resumed.claim.run);
    expect(due.claim.target).toMatchObject({ trackingNumber: reviewNumber });

    const resumedAt = new Date(dueAt.getTime() + BROWSER_EVIDENCE_LEASE_MS);
    expect(await send(poll, resumedAt)).toMatchObject({ claim: null });
    const resumedReview = await review(resumedAt);
    if (resumedReview.action !== "claim" || !resumedReview.claim)
      throw new Error("Expected renewed parcel review lease");
    expect(resumedReview.claim.run).toBe(due.claim.run);
    const refuse = (
      claim: { run: typeof runCode; lease: string },
      time: Date,
      reason: "unavailable" | "challenge",
    ) =>
      send(
        {
          action: "report",
          version,
          run: claim.run,
          lease: claim.lease,
          result: { kind: "refused", reason },
        },
        time,
      );
    expect(
      await parcelPage(resumedReview.claim, resumedAt, "delivered", "No quote"),
    ).toMatchObject({ accepted: true, verifiedStatus: null });
    expect(await review(at("2026-12-15T23:00:00Z"))).toMatchObject({
      claim: null,
    });
    const retryAt = at("2026-12-15T23:02:00Z");
    const firstRetry = await review(retryAt);
    if (firstRetry.action !== "claim" || !firstRetry.claim)
      throw new Error("Expected retry after a transient failure");
    expect(
      await parcelPage(
        firstRetry.claim,
        retryAt,
        "delivered",
        "Carrier status",
      ),
    ).toMatchObject({ accepted: true, verifiedStatus: null });
    expect(await review(at("2026-12-16T00:02:00Z"))).toMatchObject({
      claim: null,
    });
    const nextMorning = at("2026-12-16T15:00:00Z");
    const nextRetry = await review(nextMorning);
    if (nextRetry.action !== "claim" || !nextRetry.claim)
      throw new Error("Expected retry after the longer cooldown");
    expect(
      await refuse(nextRetry.claim, nextMorning, "challenge"),
    ).toMatchObject({ accepted: true });
    expect(await review(at("2026-12-16T23:00:00Z"))).toMatchObject({
      claim: null,
    });
    // A retry from Recent activity can run overnight without waking discovery.
    const reenabledAt = at("2026-12-17T08:01:00Z");
    expect(await review(reenabledAt)).toMatchObject({ claim: null });
    const resume = (
      carriers: ("ups" | "usps")[],
      resumeParcel: typeof runCode,
      grant = primary,
    ) =>
      handleBrowserEvidence(
        db,
        grant,
        { action: "claim", version, carriers, resumeParcel },
        reenabledAt,
        true,
      );
    expect(await resume(["ups"], nextRetry.claim.run, secondary)).toMatchObject(
      { claim: null },
    );
    expect(await resume(["usps"], nextRetry.claim.run)).toMatchObject({
      claim: null,
    });
    expect(await resume(["ups"], firstRetry.claim.run)).toMatchObject({
      claim: null,
    });
    expect(await review(reenabledAt, false)).toMatchObject({ claim: null });
    const fresh = await resume(["ups"], nextRetry.claim.run);
    expect(await resume(["ups"], nextRetry.claim.run)).toMatchObject({
      claim: null,
    });
    if (fresh.action !== "claim" || !fresh.claim)
      throw new Error("Expected parcel review after carrier re-enable");
    expect(fresh.claim.target).toMatchObject({ trackingNumber: reviewNumber });
    expect(
      await parcelPage(fresh.claim, reenabledAt, "delivered", "No quote"),
    ).toMatchObject({
      accepted: true,
    });
    expect(await review(reenabledAt)).toMatchObject({ claim: null });
    const manual = await resume(["ups"], fresh.claim.run);
    if (manual.action !== "claim" || !manual.claim)
      throw new Error("Expected targeted retry after missing parcel evidence");
    expect(await resume(["ups"], fresh.claim.run)).toMatchObject({
      claim: null,
    });
    expect(await refuse(manual.claim, reenabledAt, "challenge")).toMatchObject({
      accepted: true,
    });
    const renewedAt = at("2026-12-18T18:00:00Z");
    const renewed = await review(renewedAt);
    if (renewed.action !== "claim" || !renewed.claim)
      throw new Error("Expected normal recovery");
    expect(
      await parcelPage(renewed.claim, renewedAt, "delivered", "delivered"),
    ).toMatchObject({ accepted: true, verifiedStatus: "delivered" });
    expect(await review(at("2026-12-19T18:00:00Z"))).toMatchObject({
      claim: null,
    });
    // A legacy redirect followed by an unreadable page is not a pair of
    // failed parcel reviews. Keep the first cooldown on upgrade.
    const upgradeNumber = "1Z6666666666666666";
    await recordParcels([upgradeNumber], false);
    const upgradeAt = at("2026-12-19T19:00:00Z");
    const legacy = await send(poll, upgradeAt);
    if (legacy.action !== "claim" || !legacy.claim)
      throw new Error("Expected legacy lookup");
    expect(
      await send(
        {
          action: "report",
          version,
          run: legacy.claim.run,
          lease: legacy.claim.lease,
          result: { kind: "refused", reason: "redirect" },
        },
        upgradeAt,
      ),
    ).toMatchObject({ accepted: true });
    const canonical = await handleBrowserEvidence(
      db,
      primary,
      poll,
      upgradeAt,
      true,
    );
    if (canonical.action !== "claim" || !canonical.claim)
      throw new Error("Expected canonical lookup");
    expect(
      await refuse(canonical.claim, upgradeAt, "unavailable"),
    ).toMatchObject({ accepted: true });
    expect(await review(at("2026-12-19T19:59:00Z"))).toMatchObject({
      claim: null,
    });
    const upgraded = await review(at("2026-12-19T20:00:00Z"));
    expect(upgraded).toMatchObject({
      claim: { target: { trackingNumber: upgradeNumber } },
    });
    if (upgraded.action !== "claim" || !upgraded.claim)
      throw new Error("Expected first parcel review");
    expect(
      await refuse(upgraded.claim, at("2026-12-19T20:00:00Z"), "challenge"),
    ).toMatchObject({ accepted: true });
    // The reclassified parcel can be reviewed once its scope is restored.
    await repositoryQueries(db)
      .update(shipment)
      .set({ purpose: "incoming" })
      .where(eq(shipment.shortcode, other.shipmentIds[0]!));
    expect(await review(at("2026-12-19T20:01:00Z"))).toMatchObject({
      claim: { target: { trackingNumber: "1Z9999999999999999" } },
    });
    expect(await repositoryQueries(db).select().from(purchase)).toHaveLength(1);
    expect(await repositoryQueries(db).select().from(expense)).toHaveLength(0);
  });

  it("marks null discovery claims busy only when an eligible scope has an active lease", async () => {
    const { db, vendor, account, send, now } = await setup();
    const buy = await insert(db, "purchase", {
      displayLabel: "Fixture order",
      date: householdLocalDate(),
      vendorId: vendor.id,
      vendorAccountId: account.id,
    });
    const carrier = await insert(db, "vendor", { name: "UPS" });
    await parcelFixture(db, buy, carrier)(["1Z0000000000000001"], false);

    const leased = await send({ action: "claim", version, carriers: ["ups"] });
    if (leased.action !== "claim" || !leased.claim)
      throw new Error("Expected carrier claim");
    expect(leased).not.toHaveProperty("busy");

    expect(
      await send({ action: "claim", version, carriers: ["ups"] }),
    ).toMatchObject({ claim: null, busy: true });
    expect(
      await send({ action: "claim", version, carriers: ["ups", "usps"] }),
    ).toMatchObject({ claim: null, busy: true });

    const otherScope = await send({
      action: "claim",
      version,
      carriers: ["usps"],
    });
    expect(otherScope).toMatchObject({ claim: null });
    expect(otherScope).not.toHaveProperty("busy");

    const pendingOnly = await send({
      action: "claim",
      version,
      pendingOnly: true,
      carriers: ["ups"],
    });
    expect(pendingOnly).toMatchObject({ claim: null });
    expect(pendingOnly).not.toHaveProperty("busy");

    // Transient retry backoff clears leaseUntil, so the scope is no longer busy.
    expect(
      await send({
        action: "report",
        version,
        run: leased.claim.run,
        lease: leased.claim.lease,
        result: { kind: "refused", reason: "timeout" },
      }),
    ).toMatchObject({ accepted: true });
    const waitingRetry = await send({
      action: "claim",
      version,
      carriers: ["ups"],
    });
    expect(waitingRetry).toMatchObject({ claim: null });
    expect(waitingRetry).not.toHaveProperty("busy");

    // A cancelled or completed run also leaves the scope idle.
    const later = new Date(now.getTime() + 6 * 60_000);
    const retried = await send(
      { action: "claim", version, carriers: ["ups"] },
      later,
    );
    if (retried.action !== "claim" || !retried.claim)
      throw new Error("Expected retried carrier claim");
    expect(
      await send({ action: "cancel", version, run: retried.claim.run }, later),
    ).toMatchObject({ accepted: true });
    const idle = await send(
      { action: "claim", version, carriers: ["ups"] },
      later,
    );
    expect(idle).toMatchObject({ claim: null });
    expect(idle).not.toHaveProperty("busy");
  });
});
