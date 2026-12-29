import {
  productQuantityUnitSchema,
  type ProductQuantityUnit,
} from "@cubby/schemas/expense-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mailResolveInput } from "@cubby/schemas/mailbox-research";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, sql } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { orderSourceHeadField } from "~/domains/purchase-money/server/policy/payment-keys";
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

  it("compares cancelled mass in grams separately from package counts", async () => {
    const { vendor, product } = await seedWorld();
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-10-05",
      lifecycleDisposition: "cancelled",
    });
    const addLine = async (
      quantity: number,
      cost: bigint,
      unit: ProductQuantityUnit | null,
    ) => {
      const row = await insertWithShortcode(ctx.db, "expense", {
        name: "Synthetic cancellation line",
        purchaseId: order.id,
        productId: product.id,
        productQuantity: quantity,
        cost,
        date: "2026-10-05",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      if (unit) {
        await getDb(ctx.db).execute(sql`
          UPDATE "Expense" SET "productQuantityUnit" = ${unit} WHERE id = ${row.id}
        `);
      }
      return row;
    };
    const unit = productQuantityUnitSchema.enum;
    const positive = await addLine(500, 1000n, unit.gram);
    const negative = await addLine(-0.5, -1000n, unit.kilogram);
    const read = () => findCancellationConservationViolations(ctx.db);
    expect(await read()).toEqual([]);

    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantity" = 1, "productQuantityUnit" = ${unit.pound}
      WHERE id = ${positive.id}
    `);
    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantity" = -1 WHERE id = ${negative.id}
    `);
    await addLine(1, 0n, null);
    const violations = await read();
    expect(violations).toHaveLength(2);
    expect(violations[0]?.netQuantity).toBeCloseTo(-546.40763);
    expect(violations[0]?.description).toContain(" g)");
    expect(violations[1]?.netQuantity).toBe(1);
  });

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
      orderedAt: string,
    ): ExtractedOrderCandidate => ({
      orderId,
      orderedAt,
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
      payments: [{ amount: 33, chargedAt: orderedAt }],
    });

    const importConfirmationMail = async (
      orderId: string,
      messageId = `confirm-${orderId}`,
      sourceKind: "mail_message" | "vendor_export" = "mail_message",
      orderedAt = "2026-10-05T15:00:00Z",
    ) => {
      const candidate = confirmationCandidate(orderId, orderedAt);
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
          receivedAt: new Date(orderedAt),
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

  async function cancellationInputs(
    w: Awaited<ReturnType<typeof seedWorld>>,
    ids: string[],
  ) {
    const cancelChecksum = await sha256Hex(`cancel-first:${ids.join(", ")}`);
    const cancelMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      mailboxId,
      messageId: `cancel-first-${ids.join(", ")}`,
      checksum: cancelChecksum,
      sender: "orders@cancel-shop.example",
      subject: `Order ${ids.join(", ")} cancelled`,
      bodyText: `Your order ${ids.join(", ")} has been cancelled.`,
      receivedAt: new Date("2026-10-06T09:00:00Z"),
    });

    return ids.map(
      (orderId): Parameters<typeof appendOrderEvidence>[1][number] => ({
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
      }),
    );
  }

  it("keeps both cancellation notices in one Email current until their confirmations arrive", async () => {
    const w = await seedWorld();
    const ids = ["SYN-CNL-211", "SYN-CNL-212"];
    const notices = await appendOrderEvidence(
      ctx.db,
      await cancellationInputs(w, ids),
    );
    const outcomes = await settleOrderEvidence(ctx.db, notices, {
      actor: ctx.actor,
    });
    expect(outcomes.map((item) => item.status)).toEqual(["waiting", "waiting"]);
    for (const orderId of ids) {
      const confirmed = await w.importConfirmationMail(orderId);
      const ledger = await w.readLedger(confirmed.purchaseId!);
      expect(ledger.purchase.lifecycleDisposition).toBe("cancelled");
      expect(ledger.purchase.statedTotal).toBe(0n);
      expect(ledger.expenses).toHaveLength(4);
    }
    expect(await findCancellationConservationViolations(ctx.db)).toEqual([]);
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it("surfaces both held cancellations and ignores an exact replay", async () => {
    const w = await seedWorld();
    const ids = ["SYN-CNL-221", "SYN-CNL-222"];
    for (const orderId of ids) {
      const confirmed = await w.importConfirmationMail(
        orderId,
        undefined,
        "mail_message",
        orderId === ids[0] ? "2026-09-01T15:00:00Z" : undefined,
      );
      const ledger = await w.readLedger(confirmed.purchaseId!);
      await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic box",
        purchaseId: ledger.purchase.id,
      });
    }
    const inputs = await cancellationInputs(w, ids);
    const notices = await appendOrderEvidence(ctx.db, inputs);
    await settleOrderEvidence(ctx.db, notices, { actor: ctx.actor });
    const replay = await appendOrderEvidence(ctx.db, inputs);
    expect(replay.map((row) => row.id)).toEqual(notices.map((row) => row.id));
    const findings = await findUnappliedOrderCancellations(ctx.db);
    expect(findings).toHaveLength(2);
    expect(new Set(findings.map((row) => row.orderId))).toEqual(new Set(ids));
  });

  it("keeps an unchanged sibling when the full roster is resubmitted with a correction", async () => {
    const w = await seedWorld();
    const inputs = await cancellationInputs(w, ["SYN-CNL-241", "SYN-CNL-242"]);
    const first = await appendOrderEvidence(ctx.db, inputs);
    inputs[1]!.input.extraction.candidate!.orderedAt = "2026-10-05T15:00:00Z";
    const revised = await appendOrderEvidence(ctx.db, inputs);
    expect(revised[0]!.id).toBe(first[0]!.id);
    expect(revised[1]!.id).not.toBe(first[1]!.id);
    const outcomes = await settleOrderEvidence(ctx.db, revised, {
      actor: ctx.actor,
    });
    expect(outcomes.map((item) => item.status)).toEqual(["waiting", "waiting"]);
  });

  it("does not treat two spellings of one order as siblings", async () => {
    const w = await seedWorld();
    const inputs = await cancellationInputs(w, ["SYN-CNL-251", "#syn-cnl-251"]);
    const notices = await appendOrderEvidence(ctx.db, inputs);
    expect(notices.map((row) => row.answerHash)).toEqual([null, null]);
  });

  it("a separate correction with the same Email checksum replaces the old cancellation answer", async () => {
    const w = await seedWorld();
    const ids = ["SYN-CNL-231", "SYN-CNL-232", "SYN-CNL-233"];
    const inputs = await cancellationInputs(w, ids);
    const originals = await appendOrderEvidence(ctx.db, inputs.slice(0, 2));
    await appendOrderEvidence(ctx.db, inputs.slice(2));
    for (const original of originals) {
      expect(
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "order", observationId: original.id },
          { actor: ctx.actor },
        ),
      ).toEqual({ kind: "noop", reason: "superseded_by_source_head" });
    }
    const confirmed = await w.importConfirmationMail(ids[0]!);
    expect(
      (await w.readLedger(confirmed.purchaseId!)).purchase.lifecycleDisposition,
    ).toBe("active");
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it("treats cancellation-first as an evidence wait and converges identically when confirmation arrives later", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-202";
    const [waitingObs] = await appendOrderEvidence(
      ctx.db,
      await cancellationInputs(w, [orderId]),
    );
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

  it("refuses automatic cancellation when a second order ID straddles or appears past the first 120KB mail page", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-601";
    const confirmed = await w.importConfirmationMail(orderId);
    const purchaseCode = confirmed.purchaseId!;
    const prefix = `Your order ${orderId} has been cancelled.\n`;
    // Position "Order SYN-CNL-602" so the 120,000-byte page boundary cuts right
    // through the order token ("Order SYN-CNL-" | "602").
    const markerPrefix = "Order SYN-CNL-";
    const targetPadBytes =
      120_000 - Buffer.byteLength(prefix) - Buffer.byteLength(markerPrefix);
    const padding = `${"x".repeat(Math.max(0, targetPadBytes - 1))}\n`;

    await w.linkMail({
      messageId: "cancel-boundary-split-second-order",
      purchaseCode,
      event: "cancelled",
      subject: `Order ${orderId} cancelled`,
      bodyText: `${prefix}${padding}${markerPrefix}602 details.`,
    });

    const after = await w.readLedger(purchaseCode);
    expect(after.purchase.lifecycleDisposition).toBe("active");
    expect(after.expenses).toHaveLength(2);
  });

  it("blocks cross-purchaser and superseded/rejected cancellation replays", async () => {
    const w = await seedWorld();
    const partyB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const orderId = "SYN-CNL-602";

    // Purchaser B sends a waiting cancellation before Purchaser A's confirmation.
    const [partyBCancel] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: orderId,
        input: {
          ledgerPartyId: partyB.id,
          vendorId: w.vendor.id,
          vendorAccountId: null,
          runId: null,
          primaryDocumentImageId: null,
          screenshotImageId: null,
          source: {
            kind: "mail_message",
            externalKey: `gmail:other:${orderId}`,
            checksum: await sha256Hex(`other-cancel:${orderId}`),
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
        },
      },
    ]);

    // Purchaser A also has a rejected waiting cancellation for the same order.
    const [rejectedCancel] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: orderId,
        input: {
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
          vendorAccountId: null,
          runId: null,
          primaryDocumentImageId: null,
          screenshotImageId: null,
          source: {
            kind: "mail_message",
            externalKey: `gmail:${mailboxId}:rejected-${orderId}`,
            checksum: await sha256Hex(`rejected-cancel:${orderId}`),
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
        },
      },
    ]);
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "rejection",
        kind: "reject",
        subject: `sourceOrderObservation:${rejectedCancel!.id}`,
        field: null,
        value: null,
      },
    ]);

    // Purchaser A's confirmation arrives and creates Purchase A.
    const confirmed = await w.importConfirmationMail(orderId);
    const purchaseCode = confirmed.purchaseId!;

    // Neither Purchaser B's waiting cancel nor Purchaser A's rejected cancel may cancel Purchase A.
    const afterReplay = await w.readLedger(purchaseCode);
    expect(afterReplay.purchase.lifecycleDisposition).toBe("active");

    // Directly reconciling Purchaser B's cancel observation must also refuse to target Purchase A.
    const directOther = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: partyBCancel!.id },
      { actor: ctx.actor },
    );
    expect(directOther).toEqual({
      kind: "noop",
      reason: "cancelled_order_without_purchase",
    });

    // Directly reconciling the rejected observation must noop cleanly.
    const directRejected = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: rejectedCancel!.id },
      { actor: ctx.actor },
    );
    expect(directRejected).toEqual({
      kind: "noop",
      reason: "rejected_observation",
    });

    // Neither observation should falsely surface on Purchase A in unappliedOrderCancellation.
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it("publishes cancellation-before-confirmation imports as waiting instead of conflict", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-603";
    const checksum = await sha256Hex(`wait-file-import:${orderId}`);
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: `cancel-wait-${orderId}`,
      orders: [
        {
          stableOrderId: `cancel-wait-${orderId}`,
          vendorId: w.vendor.shortcode,
          source: {
            kind: "vendor_export",
            externalKey: `synthetic:export:cancel:${orderId}`,
            checksum,
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              orderedAt: "2026-10-06T10:00:00Z",
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: null,
              lines: [],
              payments: [],
              sourceEvent: "cancelled",
            },
          },
          resolutions: [],
        },
      ],
    });
    expect(committed.status).toBe("completed");
    expect(committed.items).toEqual([
      {
        stableOrderId: `cancel-wait-${orderId}`,
        outcome: "waiting",
        purchaseId: null,
        findingCount: 0,
      },
    ]);
  });

  it("aligns detector dismissal and supersession across observation and email_link paths and binds restoration by identity", async () => {
    const w = await seedWorld();
    const orderId = "SYN-CNL-604";
    const confirmed = await w.importConfirmationMail(orderId);
    const purchaseCode = confirmed.purchaseId!;
    const ledger = await w.readLedger(purchaseCode);

    // 1. Hold cancellation with live allocation so BOTH observation and email link exist.
    await insertSettlementTransaction(ctx.db, {
      purchaseId: ledger.purchase.id,
      accountId: w.card.id,
      kind: "purchase",
      status: "posted",
      amount: 33,
      transactionDate: "2026-10-05",
      postedDate: "2026-10-06",
      merchant: w.vendor.name,
    });
    const heldMail = await w.linkMail({
      messageId: "cancel-held-dismiss-test",
      purchaseCode,
      event: "cancelled",
      subject: `Order ${orderId} cancelled`,
      bodyText: `Your order ${orderId} has been cancelled.`,
    });
    expect(await findUnappliedOrderCancellations(ctx.db)).toHaveLength(1);

    // Dismissing the email link suppresses BOTH the email link AND its observation.
    const [heldEvent] = await getDb(ctx.db)
      .select()
      .from(orderMailEvent)
      .where(eq(orderMailEvent.event, "cancelled"));
    await publishEmailLinkDecision(ctx.db, {
      eventId: heldEvent!.id,
      purchaseId: ledger.purchase.id,
      decision: "dismissed",
      evidenceChecksum: heldMail.rawChecksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: null,
    });
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });

  it("binds posted-charge restoration by identity and aligns source-head supersession across observation and email_link paths", async () => {
    const w = await seedWorld();
    const orderId2 = "SYN-CNL-605";
    const confirmed2 = await w.importConfirmationMail(orderId2);
    const purchaseCode2 = confirmed2.purchaseId!;
    const ledger2 = await w.readLedger(purchaseCode2);
    await w.linkMail({
      messageId: "cancel-first-before-restore",
      purchaseCode: purchaseCode2,
      event: "cancelled",
      subject: `Order ${orderId2} cancelled`,
      bodyText: `Your order ${orderId2} has been cancelled.`,
    });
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
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);

    // Now associate a brand-new, distinct cancellation email (held because of the posted allocation).
    await w.linkMail({
      messageId: "cancel-second-after-restore",
      purchaseCode: purchaseCode2,
      event: "cancelled",
      subject: `Order ${orderId2} cancelled`,
      bodyText: `Your order ${orderId2} has been cancelled.`,
    });
    const afterSecondCancel = await findUnappliedOrderCancellations(ctx.db);
    expect(afterSecondCancel).toEqual([
      expect.objectContaining({
        purchaseId: purchaseCode2,
        orderId: orderId2,
      }),
    ]);

    // Superseding that second observation via source-head removes BOTH observation and email_link candidates.
    const [secondObs] = await getDb(ctx.db)
      .select()
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.purchaseId, ledger2.purchase.id),
          eq(
            sourceOrderObservation.sourceExternalKey,
            `gmail:${mailboxId}:cancel-second-after-restore`,
          ),
        ),
      );
    if (!secondObs)
      throw new Error("Missing synthetic cancellation observation");
    const [replacement] = await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ...secondObs,
        id: undefined,
        orderKey: "synthetic-revised-order-key",
        extraction: {
          status: "unreadable",
          detail: "Replacement has no cancellation proof.",
        },
        contentFingerprint: "c".repeat(64),
      })
      .returning({ id: sourceOrderObservation.id });
    if (!replacement)
      throw new Error("Missing synthetic replacement observation");
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:order:vendor:${w.vendor.id}:${orderId2.toLowerCase()}`,
        field: orderSourceHeadField(secondObs),
        value: {
          observationId: replacement.id,
          supersedes: [secondObs.id],
        },
      },
    ]);
    expect(await findUnappliedOrderCancellations(ctx.db)).toEqual([]);
  });
});
