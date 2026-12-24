import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import * as contentStorage from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import * as emailEvidenceScope from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { getDb } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import { withMoneyScope } from "~/server/db/money-lock";
import { email as emailTable } from "~/server/db/schema";

import { resolveMail } from "./mail-tool";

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
});
