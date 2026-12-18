import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mailResolveInput } from "@cubby/schemas/mailbox-research";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  expense,
  financialTransactionAllocation,
  orderMailEvent,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  findCancellationConservationViolations,
  findUnappliedOrderCancellations,
} from "~/server/generic/problems/repo/detectors-integrity";

import { resolveMail } from "./mail-tool";
import { memberImport, retainedMailFixture } from "./order-import.fixtures";

describe("cancellation mail accounting, evidence waits, and unapplied detector", () => {
  const ctx = withTestDb();
  const mailboxId = "synthetic-cancel-mailbox";

  async function seedWorld() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic cancel member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic cancel shop",
      website: "https://cancel-shop.example",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic ceramic mug",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic cancel card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });

    const confirmationCandidate = (
      orderId: string,
    ): ExtractedOrderCandidate => ({
      orderId,
      orderedAt: "2026-10-05T15:00:00Z",
      merchant: vendor.name,
      currency: "USD",
      printedGrandTotal: 33,
      lines: [
        {
          title: "Synthetic ceramic mug",
          amount: 30,
          lineKind: "principal",
          quantity: 2,
        },
        {
          title: "Estimated tax",
          amount: 3,
          lineKind: "tax",
        },
      ],
      payments: [{ amount: 33, chargedAt: "2026-10-05T15:00:00Z" }],
    });

    const importConfirmationMail = async (
      orderId: string,
      messageId = `confirm-${orderId}`,
      sourceKind: "mail_message" | "vendor_export" = "mail_message",
    ) => {
      const candidate = confirmationCandidate(orderId);
      const checksum = await sha256Hex(`${messageId}:${orderId}`);
      let externalKey = `synthetic:export:${orderId}`;
      if (sourceKind === "mail_message") {
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          mailboxId,
          messageId,
          checksum,
          sender: "orders@cancel-shop.example",
          subject: `Order ${orderId} confirmed`,
          bodyText: `Thank you for your order ${orderId}. Total $33.00.`,
          receivedAt: new Date("2026-10-05T15:05:00Z"),
        });
        externalKey = `gmail:${mail.mailboxId}:${mail.messageId}`;
      }
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: `confirm-${orderId}`,
        orders: [
          {
            stableOrderId: `confirm-${orderId}`,
            vendorId: vendor.shortcode,
            source: { kind: sourceKind, externalKey, checksum },
            extraction: { status: "ready", candidate },
            resolutions: [{ kind: "existing", productId: product.shortcode }],
          },
        ],
      });
      return committed.items[0]!;
    };

    const linkMail = async (input: {
      messageId: string;
      purchaseCode: string;
      event: "cancelled" | "refunded";
      subject: string;
      bodyText: string;
      sender?: string;
    }) => {
      const checksum = await sha256Hex(
        `${input.messageId}:${input.subject}:${input.bodyText}`,
      );
      const retained = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: input.messageId,
        checksum,
        sender: input.sender ?? "orders@cancel-shop.example",
        subject: input.subject,
        bodyText: input.bodyText,
        receivedAt: new Date("2026-10-06T12:00:00Z"),
      });
      await resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: retained.messageId,
          checksum: retained.rawChecksum,
          disposition: {
            kind: "linked",
            event: input.event,
            purchaseIds: [parseShortcodeFor("purchase", input.purchaseCode)],
          },
        }),
        ctx.actor,
      );
      const [emailRow] = await getDb(ctx.db)
        .select({ shortcode: emailTable.shortcode })
        .from(emailTable)
        .where(eq(emailTable.id, retained.emailId));
      return { ...retained, emailShortcode: emailRow?.shortcode ?? null };
    };

    const readLedger = async (purchaseCode: string) => {
      const db = getDb(ctx.db);
      const [row] = await db
        .select()
        .from(purchase)
        .where(and(eq(purchase.shortcode, purchaseCode), notDeleted(purchase)));
      if (!row) throw new Error(`Purchase ${purchaseCode} missing`);
      const lines = await db
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, row.id), notDeleted(expense)))
        .orderBy(expense.createdAt, expense.id);
      const observations = await db
        .select()
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.purchaseId, row.id));
      const allocations = await db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.purchaseId, row.id),
            notDeleted(financialTransactionAllocation),
          ),
        );
      return { purchase: row, expenses: lines, observations, allocations };
    };

    return {
      party,
      vendor,
      product,
      card,
      confirmationCandidate,
      importConfirmationMail,
      linkMail,
      readLedger,
    };
  }

  it("routes proved whole-order cancellation mail into handleOrderCancellation with exact cent and product-quantity reversal and idempotent replay", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-101";
    const confirmed = await w.importConfirmationMail(orderId);
    expect(confirmed.outcome).toBe("created");
    const purchaseCode = confirmed.purchaseId!;

    const firstNotice = await w.linkMail({
      messageId: "cancel-notice-1",
      purchaseCode,
      event: "cancelled",
      subject: `Order ${orderId} cancelled`,
      bodyText: `Your order ${orderId} has been cancelled. You will not be charged.`,
    });

    const afterFirst = await w.readLedger(purchaseCode);
    expect(afterFirst.purchase.lifecycleDisposition).toBe("cancelled");
    expect(afterFirst.purchase.statedTotal).toBe(0n);
    // 2 original lines (mug + tax) + 2 signed offsets.
    expect(afterFirst.expenses).toHaveLength(4);
    expect(
      afterFirst.expenses.reduce((sum, line) => sum + (line.cost ?? 0n), 0n),
    ).toBe(0n);

    const productLines = afterFirst.expenses.filter(
      (line) => line.productId === w.product.id,
    );
    expect(productLines).toHaveLength(2);
    expect(
      productLines.map((line) => ({
        cost: line.cost,
        qty: line.productQuantity,
      })),
    ).toEqual([
      { cost: 3000n, qty: 2 },
      { cost: -3000n, qty: -2 },
    ]);

    const taxLines = afterFirst.expenses.filter(
      (line) => line.lineKind === "tax",
    );
    expect(taxLines).toHaveLength(2);
    expect(taxLines.every((line) => line.productId === null)).toBe(true);
    expect(taxLines.reduce((sum, line) => sum + (line.cost ?? 0n), 0n)).toBe(
      0n,
    );

    const cancelObs = afterFirst.observations.find(
      (obs) => obs.extraction.candidate?.sourceEvent === "cancelled",
    );
    expect(cancelObs).toMatchObject({
      checksum: firstNotice.rawChecksum,
      emailId: firstNotice.emailId,
      purchaseId: afterFirst.purchase.id,
    });

    // Zero conservation violations and zero unapplied cancellations.
    expect(await findCancellationConservationViolations(ctx.db)).toEqual([]);
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);

    // Repeated cancellation notices (same email and a second notice) are idempotent.
    await resolveMail(
      ctx.db,
      mailResolveInput.parse({
        mailboxId,
        messageId: firstNotice.messageId,
        checksum: firstNotice.rawChecksum,
        disposition: {
          kind: "linked",
          event: "cancelled",
          purchaseIds: [parseShortcodeFor("purchase", purchaseCode)],
        },
      }),
      ctx.actor,
    );
    await w.linkMail({
      messageId: "cancel-notice-2",
      purchaseCode,
      event: "cancelled",
      subject: `Order cancellation confirmation for ${orderId}`,
      bodyText: `Cancellation of your order ${orderId} is confirmed.`,
    });
    const afterReplay = await w.readLedger(purchaseCode);
    expect(afterReplay.expenses).toHaveLength(4);
    expect(afterReplay.purchase.lifecycleDisposition).toBe("cancelled");
    expect(afterReplay.purchase.statedTotal).toBe(0n);
  });

  it("treats cancellation-first as an evidence wait and converges identically when confirmation arrives later", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-202";
    const cancelChecksum = await sha256Hex(`cancel-first:${orderId}`);
    const cancelMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      mailboxId,
      messageId: `cancel-first-${orderId}`,
      checksum: cancelChecksum,
      sender: "orders@cancel-shop.example",
      subject: `Order ${orderId} cancelled`,
      bodyText: `Your order ${orderId} has been cancelled.`,
      receivedAt: new Date("2026-10-06T09:00:00Z"),
    });

    const [waitingObs] = await appendOrderEvidence(ctx.db, [
      {
        emailId: cancelMail.emailId,
        orderKey: orderId,
        input: {
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
          vendorAccountId: null,
          runId: null,
          source: {
            kind: "mail_message",
            externalKey: `gmail:${cancelMail.mailboxId}:${cancelMail.messageId}`,
            checksum: cancelChecksum,
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              orderedAt: null,
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: null,
              lines: [],
              payments: [],
              sourceEvent: "cancelled",
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      },
    ]);

    const [earlyOutcome] = await settleOrderEvidence(ctx.db, [waitingObs!], {
      actor: ctx.actor,
    });
    expect(earlyOutcome?.status).toBe("waiting");
    expect(earlyOutcome?.purchaseId).toBeNull();
    expect(earlyOutcome?.result).toEqual({
      kind: "noop",
      reason: "cancelled_order_without_purchase",
    });
    expect(earlyOutcome?.gaps).toEqual([
      expect.objectContaining({
        kind: "evidence",
        workClass: "evidence_wait",
        roster: "missing_evidence",
        cause: "purchaseEvent.order.cancelled_order_without_purchase",
      }),
    ]);

    // Confirmation arrives later -> waiting cancellation automatically replays and applies.
    const confirmed = await w.importConfirmationMail(orderId);
    expect(confirmed.outcome).toBe("created");
    const ledger = await w.readLedger(confirmed.purchaseId!);
    expect(ledger.purchase.lifecycleDisposition).toBe("cancelled");
    expect(ledger.purchase.statedTotal).toBe(0n);
    expect(ledger.expenses).toHaveLength(4);
    expect(
      ledger.expenses.reduce((sum, line) => sum + (line.cost ?? 0n), 0n),
    ).toBe(0n);
    const productLines = ledger.expenses.filter(
      (line) => line.productId === w.product.id,
    );
    expect(productLines).toHaveLength(2);
    expect(
      productLines.reduce((sum, line) => sum + (line.productQuantity ?? 0), 0),
    ).toBe(0);
    expect(await findCancellationConservationViolations(ctx.db)).toEqual([]);
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it("holds partial cancellation mail and partial cancellation observations without auto-cancelling or false-positiving unappliedOrderCancellation", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-303";
    const confirmed = await w.importConfirmationMail(orderId);
    const purchaseCode = confirmed.purchaseId!;

    const partialMail = await w.linkMail({
      messageId: "partial-cancel-mail",
      purchaseCode,
      event: "cancelled",
      subject: `Partial cancellation for order ${orderId}`,
      bodyText: `One item from your order ${orderId} was cancelled. Remaining items will still ship.`,
    });

    const afterMail = await w.readLedger(purchaseCode);
    expect(afterMail.purchase.lifecycleDisposition).toBe("active");
    expect(afterMail.purchase.statedTotal).toBe(3300n);
    expect(afterMail.expenses).toHaveLength(2);
    expect(
      afterMail.observations.some(
        (obs) => obs.extraction.candidate?.sourceEvent === "cancelled",
      ),
    ).toBe(false);

    const [eventRow] = await getDb(ctx.db)
      .select()
      .from(orderMailEvent)
      .where(eq(orderMailEvent.orderMailId, partialMail.id));
    expect(eventRow?.payload).toMatchObject({ cancellationScope: "partial" });

    // Partial cancellation observation (cancelled line total $10 != $33) is also held.
    const [partialObs] = await appendOrderEvidence(ctx.db, [
      {
        emailId: partialMail.emailId,
        orderKey: orderId,
        input: {
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
          vendorAccountId: null,
          runId: null,
          source: {
            kind: "mail_message",
            externalKey: `gmail:${mailboxId}:partial-obs`,
            checksum: await sha256Hex("partial-obs"),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              orderedAt: "2026-10-06",
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 10,
              lines: [
                {
                  title: "Cancelled portion",
                  amount: 10,
                  lineKind: "principal",
                },
              ],
              payments: [],
              sourceEvent: "cancelled",
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      },
    ]);
    const partialResult = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: partialObs!.id },
      { actor: ctx.actor },
    );
    expect(partialResult.kind).toBe("conflict");
    expect(
      (await w.readLedger(purchaseCode)).purchase.lifecycleDisposition,
    ).toBe("active");
    // Partial cancellation must NOT appear as an unapplied whole-order cancellation.
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it.each([
    ["shipment", "SYN-CNL-901"],
    ["settlement", "SYN-CNL-902"],
    ["refund_mail", "SYN-CNL-903"],
    ["independent_export", "SYN-CNL-904"],
  ] as const)(
    "preserves order-cancellation guards (%s) and surfaces the held active Purchase in unappliedOrderCancellation until dismissed",
    async (guard, orderId) => {
      const w = await seedWorld();
      const confirmed = await w.importConfirmationMail(
        orderId,
        `confirm-${orderId}`,
        guard === "independent_export" ? "vendor_export" : "mail_message",
      );
      const purchaseCode = confirmed.purchaseId!;
      const before = await w.readLedger(purchaseCode);

      if (guard === "shipment") {
        await insertWithShortcode(ctx.db, "shipment", {
          name: "Synthetic shipment box",
          purchaseId: before.purchase.id,
        });
      } else if (guard === "settlement") {
        await insertSettlementTransaction(ctx.db, {
          purchaseId: before.purchase.id,
          accountId: w.card.id,
          kind: "purchase",
          status: "posted",
          amount: 33,
          transactionDate: "2026-10-05",
          postedDate: "2026-10-06",
          merchant: w.vendor.name,
        });
      } else if (guard === "refund_mail") {
        await w.linkMail({
          messageId: `refund-${orderId}`,
          purchaseCode,
          event: "refunded",
          subject: `Refund issued for order ${orderId}`,
          bodyText: `We issued a refund for order ${orderId}.`,
        });
      }

      const cancelMail = await w.linkMail({
        messageId: `cancel-${orderId}`,
        purchaseCode,
        event: "cancelled",
        subject: `Order ${orderId} cancelled`,
        bodyText: `Your order ${orderId} has been cancelled.`,
      });

      const after = await w.readLedger(purchaseCode);
      expect(after.purchase.lifecycleDisposition).toBe("active");
      expect(after.purchase.statedTotal).toBe(3300n);
      expect(after.expenses).toHaveLength(2);
      expect(
        after.observations.some(
          (obs) =>
            obs.extraction.candidate?.sourceEvent === "cancelled" &&
            obs.checksum === cancelMail.rawChecksum,
        ),
      ).toBe(true);

      // Held cancellation is surfaced by unappliedOrderCancellation.
      const findings = await findUnappliedOrderCancellations(ctx.db);
      expect(findings).toEqual([
        expect.objectContaining({
          purchaseId: purchaseCode,
          vendorId: w.vendor.shortcode,
          orderId,
          netVendorCents: 3300,
          evidenceKind: "observation",
          emailId: cancelMail.emailShortcode,
        }),
      ]);

      // Dismissing/resolving via DecisionCurrentState clears the finding.
      await appendDecisionFixtures(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: `purchase:${after.purchase.id}`,
          field: "lifecycleDisposition",
          value: "active",
        },
      ]);
      expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
    },
  );

  it("restores a mail-cancelled Purchase when a posted charge arrives later without triggering unappliedOrderCancellation", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-404";
    const confirmed = await w.importConfirmationMail(orderId);
    const purchaseCode = confirmed.purchaseId!;

    await w.linkMail({
      messageId: "cancel-before-charge",
      purchaseCode,
      event: "cancelled",
      subject: `Order ${orderId} cancelled`,
      bodyText: `Your order ${orderId} has been cancelled.`,
    });
    expect(
      (await w.readLedger(purchaseCode)).purchase.lifecycleDisposition,
    ).toBe("cancelled");

    const postedCharge = await seedBankTransaction(ctx.db, {
      accountId: w.card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(33),
      transactionDate: "2026-10-06",
      postedDate: "2026-10-07",
      merchant: "SYNTHETIC CANCEL SHOP",
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: postedCharge.id },
      { actor: ctx.actor },
    );

    const restored = await w.readLedger(purchaseCode);
    expect(restored.purchase.lifecycleDisposition).toBe("active");
    expect(restored.purchase.statedTotal).toBe(3300n);
    expect(restored.expenses).toHaveLength(2);
    expect(restored.allocations).toHaveLength(1);
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it("surfaces legacy linked cancellation emails without an observation in unappliedOrderCancellation and respects link dismissal", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-505";
    const confirmed = await w.importConfirmationMail(orderId);
    const purchaseCode = confirmed.purchaseId!;
    const ledger = await w.readLedger(purchaseCode);

    const legacyChecksum = await sha256Hex(`legacy-cancel:${orderId}`);
    const legacyMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      mailboxId,
      messageId: "legacy-cancel-link",
      checksum: legacyChecksum,
      sender: "orders@cancel-shop.example",
      subject: `Order ${orderId} cancelled`,
      bodyText: `Your order ${orderId} has been cancelled.`,
      receivedAt: new Date("2026-10-06T12:00:00Z"),
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: legacyMail.id,
        event: "cancelled",
        orderId,
        sourceKey: await sha256Hex(`legacy:${ledger.purchase.id}`),
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      eventId: event!.id,
      purchaseId: ledger.purchase.id,
      decision: "linked",
      evidenceChecksum: legacyChecksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "agent",
    });

    const [legacyEmailRow] = await getDb(ctx.db)
      .select({ shortcode: emailTable.shortcode })
      .from(emailTable)
      .where(eq(emailTable.id, legacyMail.emailId));
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([
      expect.objectContaining({
        purchaseId: purchaseCode,
        orderId,
        evidenceKind: "email_link",
        emailId: legacyEmailRow?.shortcode,
        observationId: null,
      }),
    ]);

    // Dismissing the email link removes the finding.
    await publishEmailLinkDecision(ctx.db, {
      eventId: event!.id,
      purchaseId: ledger.purchase.id,
      decision: "dismissed",
      evidenceChecksum: legacyChecksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: null,
    });
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });
});
