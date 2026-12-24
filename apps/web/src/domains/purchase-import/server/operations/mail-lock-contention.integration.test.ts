import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as contentStorage from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  memberImportWorld,
  retainedMailFixture,
  sourceOrderObservationFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import * as emailEvidenceScope from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { startMemberSession } from "~/domains/run/server/repo/member-session";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import { withMoneyScope } from "~/server/db/money-lock";
import {
  email as emailTable,
  emailTrackingRef,
  entityIdentity,
  importSourceClaim,
  orderMailEvent,
  run as runTable,
} from "~/server/db/schema";

import { readMail, resolveMail } from "./mail-tool";

describe("mail import & resolveMail lock contention fixes", () => {
  const ctx = withTestDb();

  it("skips withEmailEvidenceWrite and R2 GETs on no-op admitMailImport rechecks", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-noop-recheck",
      checksum: "a".repeat(64),
      subject: "Order SYN-NOOP-1",
      bodyText: "Thank you for order SYN-NOOP-1",
    });

    const scopeSpy = vi.spyOn(emailEvidenceScope, "withEmailEvidenceWrite");
    const r2Spy = vi.spyOn(
      contentStorage.productionOrderMailContentStorage,
      "get",
    );
    onTestFinished(() => {
      scopeSpy.mockRestore();
      r2Spy.mockRestore();
    });

    // Mailbox is not enabled for automatic import -> preflight returns [] without lock or R2!
    const resultDisabled = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
      capabilityRecheck: true,
    });
    expect(resultDisabled).toEqual([]);
    expect(scopeSpy).not.toHaveBeenCalled();
    expect(r2Spy).not.toHaveBeenCalled();

    // Non-automatic senderRecheck for unverified sender -> preflight returns [] without lock or R2!
    const resultSender = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      senderRecheck: {
        sender: "unknown@unverified.example",
        vendorId: seller.shortcode,
      },
    });
    expect(resultSender).toEqual([]);
    expect(scopeSpy).not.toHaveBeenCalled();
    expect(r2Spy).not.toHaveBeenCalled();
  });

  it("runs lockMailSources without R2 I/O during admitMailImport", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-no-r2-lock",
      checksum: "b".repeat(64),
      subject: "Order SYN-ADMIT-1",
      bodyText: "Order SYN-ADMIT-1 confirmation",
    });

    const r2Spy = vi.spyOn(
      contentStorage.productionOrderMailContentStorage,
      "get",
    );
    onTestFinished(() => r2Spy.mockRestore());

    // Member-selected admission takes row locks on OrderMail/Email — must do zero R2 GETs!
    const admitted = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      expectedChecksums: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
    });
    expect(admitted).toHaveLength(1);
    expect(r2Spy).not.toHaveBeenCalled();
  });

  it("runs resolveMail non-graph dispositions under shared email:<id> scope concurrently with other scopes", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const unrelatedMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-scoped-unrelated",
      checksum: "c".repeat(64),
      subject: "Weekly newsletter",
      bodyText: "Not an order",
    });
    const unresolvedMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-scoped-unresolved",
      checksum: "d".repeat(64),
      subject: "Order SYN-WAIT-1",
      bodyText: "Order SYN-WAIT-1 received",
    });
    const dismissedMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-scoped-dismissed",
      checksum: "e".repeat(64),
      subject: "Rate your purchase",
      bodyText: "Leave a review",
    });

    const exclusiveSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => exclusiveSpy.mockRestore());

    // Hold a shared money scope on an unrelated email on another connection.
    // All three non-graph dispositions must run concurrently without blocking
    // and without acquiring exclusive withMoneyLock.
    await withMoneyScope(ctx.db, ["email:unrelated-other-email"], async () => {
      const resUnrelated = await resolveMail(
        ctx.db,
        {
          mailboxId: unrelatedMail.mailboxId,
          messageId: unrelatedMail.messageId,
          checksum: unrelatedMail.rawChecksum,
          disposition: { kind: "unrelated", reason: "Synthetic newsletter" },
        },
        ctx.actor,
      );
      expect(resUnrelated.status).toBe("completed");

      const resUnresolved = await resolveMail(
        ctx.db,
        {
          mailboxId: unresolvedMail.mailboxId,
          messageId: unresolvedMail.messageId,
          checksum: unresolvedMail.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "unknown",
            reason: "Needs synthetic review",
          },
        },
        ctx.actor,
      );
      expect(resUnresolved.status).toBe("unsettled");

      const resDismissed = await resolveMail(
        ctx.db,
        {
          mailboxId: dismissedMail.mailboxId,
          messageId: dismissedMail.messageId,
          checksum: dismissedMail.rawChecksum,
          disposition: {
            kind: "dismissed_non_actionable",
            category: "review_request",
            reason: "Review prompt only",
          },
        },
        ctx.actor,
      );
      expect(resDismissed.status).toBe("completed");
    });

    expect(exclusiveSpy).not.toHaveBeenCalled();

    const [savedDismissed] = await getDb(ctx.db)
      .select({ status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.id, dismissedMail.emailId));
    expect(savedDismissed?.status).toBe("completed");
  });

  it("pre-hydrates R2 content outside withMoneyLock for resolveMail shipment disposition", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-shipment-preload",
      checksum: "f".repeat(64),
      subject: "Your package is on the way",
      bodyText: "Tracking number 1Z999AA10123456784",
    });

    const recordedShipment = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/1Z999AA10123456784",
          externalKey: "preload-ship-1",
          capturedAt: "2026-07-05T12:00:00Z",
          content: "Tracking 1Z999AA10123456784 in transit",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "1Z999AA10123456784",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "UPS",
            trackingNumber: "1Z999AA10123456784",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "preload-ship-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-05" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "UPS",
                trackingNumber: "1Z999AA10123456784",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );

    let insideLock = false;
    let r2CallsInsideLock = 0;
    let r2CallsOutsideLock = 0;

    const originalWithMoneyLock = moneyLock.withMoneyLock;
    const lockSpy = vi
      .spyOn(moneyLock, "withMoneyLock")
      .mockImplementation(async (db, fn, options) =>
        originalWithMoneyLock(
          db,
          async (tx) => {
            insideLock = true;
            try {
              return await fn(tx);
            } finally {
              insideLock = false;
            }
          },
          options,
        ),
      );
    const originalGetContent =
      contentStorage.productionOrderMailContentStorage.get.bind(
        contentStorage.productionOrderMailContentStorage,
      );
    const r2Spy = vi
      .spyOn(contentStorage.productionOrderMailContentStorage, "get")
      .mockImplementation(async (...args) => {
        if (insideLock) r2CallsInsideLock += 1;
        else r2CallsOutsideLock += 1;
        return originalGetContent(...args);
      });
    onTestFinished(() => {
      lockSpy.mockRestore();
      r2Spy.mockRestore();
    });

    // Even when assertRetainedCarrierShipment refuses (no captured observation),
    // ownedMail inside withMoneyLock must reuse the preloaded R2 content with
    // zero R2 GETs inside the lock!
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId: mail.mailboxId,
          messageId: mail.messageId,
          checksum: mail.rawChecksum,
          expected: {
            status: "pending",
            outcome: "not_imported",
            runId: null,
            revision: null,
          },
          _runExecution: { operationId: "op-shipment-preload" },
          disposition: {
            kind: "shipment",
            shipmentId: recordedShipment.shipmentIds[0]!,
          },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/carrier-only|captured/i);

    expect(r2CallsOutsideLock).toBeGreaterThan(0);
    expect(r2CallsInsideLock).toBe(0);
  });

  it("reopens an ambiguous agent link cleanly under a member_session actor.runId without MoneyLockUpgradeError", async () => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const source = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-member-session-reopen",
      checksum: "1".repeat(64),
      subject: "Order SYN-REOPEN-SESSION-1",
      bodyText: "Order SYN-REOPEN-SESSION-1 confirmation.",
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        orderKeys: ["SYN-REOPEN-SESSION-1"],
        mailKeysChecksum: source.rawChecksum,
      })
      .where(eq(emailTable.id, source.emailId));
    const target = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: seller.id,
    });
    const ref = { mailboxId: source.mailboxId, messageId: source.messageId };
    const baseAgentActor = {
      ...ctx.actor,
      oauthClientId: "synthetic-agent",
      agentId: "member-session:synthetic-agent",
    };

    // Step 1: initial identity_ambiguity unresolved outcome by agent.
    const initial = await readMail(ctx.db, ref, ctx.actor);
    await resolveMail(
      ctx.db,
      {
        ...ref,
        checksum: source.rawChecksum,
        expected: initial.state!,
        disposition: {
          kind: "unresolved",
          category: "identity_ambiguity",
          reason: "Synthetic ambiguity before link.",
        },
        _runExecution: { operationId: "reopen-session:1-ambiguity" },
      },
      baseAgentActor,
    );

    // Step 2: start a member_session Run and link via that Run.
    const [identity] = await getDb(ctx.db)
      .select({ shortcode: entityIdentity.shortcode })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, source.emailId))
      .limit(1);
    await getDb(ctx.db).insert(orderMailEvent).values({
      orderMailId: source.id,
      event: "confirmation",
      orderId: "SYN-REOPEN-SESSION-1",
      sourceKey: "syn-reopen-session-1",
    });
    const session = await startMemberSession(ctx.db, ctx.actor, [
      identity!.shortcode!,
    ]);
    const [sessionRun] = await getDb(ctx.db)
      .select({ id: runTable.id })
      .from(runTable)
      .where(eq(runTable.shortcode, session.run))
      .limit(1);
    const sessionActor = {
      ...baseAgentActor,
      runId: sessionRun!.id,
    };

    const beforeLink = await readMail(ctx.db, ref, ctx.actor);
    await resolveMail(
      ctx.db,
      {
        ...ref,
        checksum: source.rawChecksum,
        expected: beforeLink.state!,
        disposition: {
          kind: "linked",
          purchaseIds: [target.shortcode],
          event: "confirmation",
        },
        _runExecution: {
          operationId: "reopen-session:2-link",
          runId: sessionRun!.id,
        },
      },
      sessionActor,
    );

    // Step 3: reopen the agent link while actor.runId is the non-mail-import
    // member_session Run! Must take exclusive cubby:money and succeed cleanly
    // without throwing MoneyLockUpgradeError.
    const linked = await readMail(ctx.db, ref, ctx.actor);
    const reopened = await resolveMail(
      ctx.db,
      {
        ...ref,
        checksum: source.rawChecksum,
        expected: linked.state!,
        disposition: {
          kind: "unresolved",
          category: "identity_ambiguity",
          question: "purchase_link",
          waitingOn: {
            kind: "order",
            orderId: "SYN-REOPEN-SESSION-1",
            vendorId: seller.shortcode,
          },
          reason: "Reopen ambiguous agent link under member_session Run.",
        },
        _runExecution: {
          operationId: "reopen-session:3-reopen",
          runId: sessionRun!.id,
        },
      },
      sessionActor,
    );
    expect(reopened.status).toBe("unsettled");
  });

  it("serializes concurrent scoped resolveMail calls sharing actor.runId without Postgres deadlock", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const mail1 = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-shared-run-1",
      checksum: "2".repeat(64),
      subject: "Newsletter one",
      bodyText: "Unrelated notice 1",
    });
    const mail2 = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-shared-run-2",
      checksum: "3".repeat(64),
      subject: "Newsletter two",
      bodyText: "Unrelated notice 2",
    });

    const [admission] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail1.mailboxId,
      messageIds: [mail1.id, mail2.id],
      expectedChecksums: [
        { orderMailId: mail1.id, checksum: mail1.rawChecksum },
        { orderMailId: mail2.id, checksum: mail2.rawChecksum },
      ],
    });
    const runActor = {
      ...ctx.actor,
      runId: admission!.row.id,
    };

    const exclusiveSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => exclusiveSpy.mockRestore());

    // Two concurrent non-graph resolutions on different Emails under the same
    // mail_import Run must serialize cleanly on `run:<runId>` without FOR SHARE
    // -> FOR UPDATE deadlock and without taking exclusive cubby:money.
    const [res1, res2] = await Promise.all([
      resolveMail(
        ctx.db,
        {
          mailboxId: mail1.mailboxId,
          messageId: mail1.messageId,
          checksum: mail1.rawChecksum,
          disposition: {
            kind: "dismissed_non_actionable",
            category: "review_request",
            reason: "Concurrent dismissal 1",
          },
          _runExecution: {
            operationId: "shared-run:dismiss-1",
            runId: admission!.row.id,
          },
        },
        runActor,
      ),
      resolveMail(
        ctx.db,
        {
          mailboxId: mail2.mailboxId,
          messageId: mail2.messageId,
          checksum: mail2.rawChecksum,
          disposition: {
            kind: "dismissed_non_actionable",
            category: "review_request",
            reason: "Concurrent dismissal 2",
          },
          _runExecution: {
            operationId: "shared-run:dismiss-2",
            runId: admission!.row.id,
          },
        },
        runActor,
      ),
    ]);
    expect(res1.status).toBe("completed");
    expect(res2.status).toBe("completed");
    expect(exclusiveSpy).not.toHaveBeenCalled();
  });

  it("does not persist Email.structuredSignals or EmailTrackingRef when admitMailImport preflight returns 0 runs", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      {
        vendor: {
          orderEmailSenders: ["orders@shop.example"],
        },
      },
    );
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: party.id,
    });
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: seller.id,
        vendorAccountId: account.id,
        orderId: "SYN-PREFLIGHT-TARGET",
        date: "2026-08-01",
      },
      ctx.actor,
    );
    const claimRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const [claim] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: party.id,
        vendorAccountId: account.id,
        kind: "vendor_export",
        externalKey: "history:preflight-no-write",
        checksum: "4".repeat(64),
        firstRunId: claimRun.id,
        lastRunId: claimRun.id,
      })
      .returning();
    const obs = await sourceOrderObservationFixture(ctx.db, {
      sourceClaimId: claim!.id,
      orderKey: "SYN-PREFLIGHT-TARGET",
      purchaseId: order.id,
      vendorId: seller.id,
      runId: claimRun.id,
    });
    const evidenceFingerprint = await sha256Hex(
      JSON.stringify([
        {
          sourceId: obs.id,
          checksum: "a".repeat(64),
          outputFingerprint: obs.contentFingerprint,
        },
      ]),
    );

    // Seed an Email whose body prints a DIFFERENT order & tracking number, with
    // stale/null mailKeysChecksum and custom structuredSignals + EmailTrackingRef.
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-preflight-no-write",
      checksum: "5".repeat(64),
      sender: "orders@shop.example",
      subject: "Order SYN-OTHER-999 shipped",
      bodyText: "Order SYN-OTHER-999 tracking 1Z999AA10123456784",
    });
    const sentinelSignals = {
      version: 1 as const,
      parcels: [],
      orders: [],
      carrierFeed: null,
      letterOnly: false,
      trackingLinks: [],
      resolvedTracking: [
        {
          order: "SENTINEL-ORD",
          number: "SENTINELTRACKING999",
          carrier: "UPS" as const,
        },
      ],
    };
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        orderKeys: null,
        mailKeysChecksum: null,
        structuredSignals: sentinelSignals,
      })
      .where(eq(emailTable.id, mail.emailId));
    await getDb(ctx.db).insert(emailTrackingRef).values({
      emailId: mail.emailId,
      normalizedNumber: "SENTINELTRACKING999",
      carrier: "SyntheticCarrier",
    });

    const scopeSpy = vi.spyOn(emailEvidenceScope, "withEmailEvidenceWrite");
    onTestFinished(() => scopeSpy.mockRestore());

    const result = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      senderRecheck: {
        sender: "orders@shop.example",
        vendorId: seller.shortcode,
        purchase: {
          purchaseId: order.shortcode,
          orderId: "SYN-PREFLIGHT-TARGET",
          evidenceFingerprint,
        },
      },
    });
    expect(result).toEqual([]);
    expect(scopeSpy).not.toHaveBeenCalled();

    // Verify preflight did NOT persist derived keys or clobber structuredSignals / EmailTrackingRef!
    const [afterEmail] = await getDb(ctx.db)
      .select({
        orderKeys: emailTable.orderKeys,
        mailKeysChecksum: emailTable.mailKeysChecksum,
        structuredSignals: emailTable.structuredSignals,
      })
      .from(emailTable)
      .where(eq(emailTable.id, mail.emailId));
    expect(afterEmail?.orderKeys).toBeNull();
    expect(afterEmail?.mailKeysChecksum).toBeNull();
    expect(afterEmail?.structuredSignals).toEqual(sentinelSignals);

    const refs = await getDb(ctx.db)
      .select({ normalizedNumber: emailTrackingRef.normalizedNumber })
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mail.emailId));
    expect(refs).toEqual([{ normalizedNumber: "SENTINELTRACKING999" }]);
  });
});
