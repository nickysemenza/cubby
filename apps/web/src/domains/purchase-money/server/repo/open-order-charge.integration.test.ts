/** A charge meets an order whose mails print a number but no total. One order
 * must stay one Purchase, and a wrong join must be easy to take back for good. */
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "@cubby/schemas/duplicates";
import type { EmailPurchaseDecisionValue } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import {
  duplicateFoldUndoResult,
  financialBookingInput,
  financialSettlementAllocationInput,
  purchaseSeparationPreview,
} from "@cubby/schemas/financial-booking";
import {
  parseShortcodeFor,
  type PurchaseId,
  type PurchaseShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { emailLinkDecisionsForEmailsSql } from "~/domains/email/server/repo/email-decision-sql";
import {
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import { updateExpense } from "~/domains/expense/server/repo/crud";
import { effectiveExpenseOutingSql } from "~/domains/expense/server/repo/expense-inheritance";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import {
  bookedChargeFixture,
  liveExpenseCents,
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  reclassifyPurchaseDocument,
  updatePurchase,
} from "~/domains/purchase/server/repo/purchase";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { listSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import { decideStatement } from "~/domains/transaction-import/server/repo/statement-decisions";
import { acceptStatementHistory } from "~/domains/transaction-import/server/repo/statement-history";
import { shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { auditLog, entityIdentity } from "~/server/db/retained-tables";
import {
  email,
  entityAttachment,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  orderMailEvent,
  purchase,
  shipment,
  shipmentItem,
  sourceOrderObservation,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import {
  createImageFixture,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { readWorkQueueFixture } from "~/server/testing/work-queue.fixtures";
import { discoverPurchases } from "~/server/workflows/catch-up";

import { readLiveDuplicateFold } from "./duplicate-fold";
import {
  bookFinancialTransaction,
  commitFinancialBooking,
  previewFinancialBooking,
} from "./financial-booking";
import {
  commitFinancialBookingBatch,
  previewFinancialBookingBatch,
} from "./financial-booking-batch";
import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import {
  recordOpenOrderJoin,
  refusedPurchases,
  refusedPurchasesSql,
} from "./open-order-charge";
import { mailFitsVendorSql, normalizedOrderIdSql } from "./order-identity-sql";
import { bookUnconfirmedOrder } from "./order-purchase-review";
import {
  readItemizations,
  undoPurchaseItemization,
} from "./purchase-itemization";
import {
  openGroupedDuplicateSettlementReview,
  reconcilePurchaseOrder,
} from "./reconcile-purchase-order";
import { settleOrderEvidence } from "./settle-order-evidence";

const ORDERED = "2026-10-01";

describe("a charge beside an order without a total", () => {
  const ctx = withTestDb();

  async function world() {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const order = async (
      orderId: string | null,
      own: Partial<typeof purchase.$inferInsert> = {},
    ) => {
      const [row] = await createPurchaseEventRecords(ctx.db, "purchase", [
        {
          vendorId: vendor.id,
          date: ORDERED,
          orderId,
          purchaserOverrideId: party.id,
          ...own,
        },
      ]);
      return row!;
    };
    const charge = (
      own: Partial<Parameters<typeof seedBankTransaction>[1]> = {},
    ) =>
      seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 4200n,
        transactionDate: "2026-10-02",
        postedDate: "2026-10-03",
        merchant: vendor.name,
        ...own,
      });
    const reconcile = (row: Awaited<ReturnType<typeof charge>>) =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: row.id },
        { actor: ctx.actor },
      );
    /** Purchases that hold this charge, and how many Purchases there are. */
    const books = async (row: Awaited<ReturnType<typeof charge>>) => {
      const held = await getDb(ctx.db)
        .select({
          purchaseId: financialTransactionAllocation.purchaseId,
          cents: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, row.id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        );
      const all = await getDb(ctx.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(isNull(purchase.deletedAt));
      return { held, purchases: all.length };
    };
    return { party, vendor, card, order, charge, reconcile, books };
  }

  type World = Awaited<ReturnType<typeof world>>;
  /** Import the order again once something prints its total. */
  const printLater = async (
    w: World,
    total: number,
    byMail = true,
    currency = "USD",
  ) => {
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      vendorId: w.vendor.id,
      messageId: "synthetic-confirmation",
      checksum: "d".repeat(64),
      subject: "Order SYNTH-OPEN-1 confirmed",
      bodyText: `Order SYNTH-OPEN-1. Mug $${total - 12}.00. Bowl $12.00. Order total: $${total}.00`,
      receivedAt: new Date(`${ORDERED}T18:00:00Z`),
    });
    return memberImport(ctx.db, ctx.actor, {
      key: "synthetic-later-total",
      orders: [
        {
          stableOrderId: "synthetic-later-total",
          vendorId: w.vendor.shortcode,
          source: byMail
            ? mailSource(mail)
            : {
                kind: "vendor_export",
                externalKey: "synthetic:export:later-total",
                checksum: "e".repeat(64),
              },
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTH-OPEN-1",
              orderedAt: `${ORDERED}T18:00:00Z`,
              merchant: w.vendor.name,
              currency,
              printedGrandTotal: total,
              lines: [
                {
                  title: "Synthetic mug",
                  amount: total - 12,
                  lineKind: "principal",
                },
                {
                  title: "Synthetic bowl",
                  amount: 12,
                  lineKind: "principal",
                },
              ],
              payments: [],
            },
          },
        },
      ],
    }).then(({ committed }) => committed.items[0]!.outcome);
  };

  /** Purchases whose source review the member can open from the work queue. */
  const reviewsOf = async (w: World) =>
    (
      await readWorkQueueFixture(ctx.db, {
        input: { executor: "human", reason: ["order-source-review"] },
        memberPartyId: w.party.id,
        memberOnly: true,
      })
    ).items.map(({ id }) => id);

  // The shared Likely duplicates list also names these pairs; these are the cards.
  const openQuestions = () =>
    getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.status, "open"),
          ne(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
        ),
      );

  type Fold = { purchaseId: PurchaseShortcode; reconcileId: string };

  const callFinance = (
    action:
      | "duplicate_fold_receipt"
      | "preview_purchase_separation"
      | "undo_duplicate_fold",
    input: {
      purchaseId: PurchaseShortcode;
      reconcileId?: string;
      expectedState?: string;
    },
  ) =>
    callMcpTool(
      createMcpServer(),
      action === "undo_duplicate_fold" ? "finance" : "finance_read",
      { action, input },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );

  const discoverFold = (purchaseId: PurchaseShortcode) =>
    callFinance("duplicate_fold_receipt", { purchaseId });

  const readFold = async (purchaseId: PurchaseShortcode): Promise<Fold> => {
    const result = await discoverFold(purchaseId);
    expect(result.isError).toBeFalsy();
    return {
      purchaseId,
      ...z
        .strictObject({ reconcileId: z.uuid() })
        .parse(result.structuredContent),
    };
  };

  const preview = async (fold: Fold) => {
    const result = await callFinance("preview_purchase_separation", fold);
    expect(result.isError).toBeFalsy();
    return purchaseSeparationPreview.parse(result.structuredContent);
  };

  const undo = (fold: Fold, expectedState: string) =>
    callFinance("undo_duplicate_fold", { ...fold, expectedState });

  const previewAndUndo = async (fold: Fold) =>
    undo(fold, (await preview(fold)).expectedState);

  const readBookRows = () => {
    const db = getDb(ctx.db);
    return Promise.all([
      db.select().from(purchase).orderBy(purchase.id),
      db.select().from(expense).orderBy(expense.id),
      db.select().from(financialTransaction).orderBy(financialTransaction.id),
      db
        .select()
        .from(financialTransactionAllocation)
        .orderBy(financialTransactionAllocation.id),
      db.select().from(decision).orderBy(decision.id),
      db.select().from(auditLog).orderBy(auditLog.id),
      db.select().from(needsYouQuestion).orderBy(needsYouQuestion.id),
    ]);
  };

  it("joins the only open order, and one Undo separates them for good", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const paid = await w.charge();
    await w.reconcile(paid);

    expect(await w.books(paid)).toEqual({
      held: [{ purchaseId: order.id, cents: 4200n }],
      purchases: 1,
    });
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([4200]);
    const [stored] = await getDb(ctx.db)
      .select({ total: purchase.statedTotal })
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(stored).toEqual({ total: null });
    expect(await openQuestions()).toEqual([]);

    // Existing joins have a Decision receipt without a matching audit entry.
    const auditReceipts = await getDb(ctx.db)
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, order.id),
          sql`${auditLog.changes} ? 'reconcileId'`,
        ),
      );
    expect(auditReceipts).toEqual([]);
    const joinedRows = await readBookRows();
    const fold = await readFold(order.shortcode);
    const separation = await preview(fold);
    expect(separation).toMatchObject({
      beforeMinor: "4200",
      afterMinor: "4200",
    });
    expect(await readBookRows()).toEqual(joinedRows);

    const undone = await undo(fold, separation.expectedState);
    expect(undone.isError).toBeFalsy();
    const result = duplicateFoldUndoResult.parse(undone.structuredContent);
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([]);
    const apart = await w.books(paid);
    expect(apart).toMatchObject({ held: [{ cents: 4200n }], purchases: 2 });
    const restoredId = apart.held[0]!.purchaseId;
    expect(restoredId).not.toBe(order.id);
    expect(await liveExpenseCents(ctx.db, restoredId)).toEqual([4200]);
    const [restored] = await getDb(ctx.db)
      .select({ shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, restoredId));
    expect(result).toEqual({
      purchaseId: order.shortcode,
      restoredPurchaseIds: [restored!.shortcode],
      replayed: false,
    });

    // callMcpTool opens a new client and server for the retry.
    const separatedRows = await readBookRows();
    const replay = await undo(fold, separation.expectedState);
    expect(replay.isError).toBeFalsy();
    expect(replay.structuredContent).toEqual({ ...result, replayed: true });
    expect(await readBookRows()).toEqual(separatedRows);
    await w.reconcile(paid);
    expect(await w.books(paid)).toEqual(apart);
    expect((await discoverFold(order.shortcode)).structuredContent).toEqual({
      reconcileId: null,
    });
  });

  it("scopes discovery, preview, and Undo to the selected Purchase", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    await w.reconcile(await w.charge());
    const other = await w.order("SYNTH-OPEN-2");
    const joinedRows = await readBookRows();

    expect((await discoverFold(other.shortcode)).structuredContent).toEqual({
      reconcileId: null,
    });
    const fold = await readFold(order.shortcode);
    const wrong = { ...fold, purchaseId: other.shortcode };
    const wrongPreview = await callFinance(
      "preview_purchase_separation",
      wrong,
    );
    expect(wrongPreview._meta?.["cubby/error"]).toMatchObject({
      reason: "RECORD_WORK_STALE",
    });
    const wrongUndo = await undo(wrong, (await preview(fold)).expectedState);
    expect(wrongUndo.isError).toBe(true);
    expect(await readBookRows()).toEqual(joinedRows);
  });

  it("refuses to choose between multiple live charge fold receipts", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    await w.reconcile(await w.charge());
    expect(await recordOpenOrderJoin(ctx.db, ctx.actor, order.id)).toBe(true);
    const joinedRows = await readBookRows();

    const refused = await discoverFold(order.shortcode);
    expect(refused.isError).toBe(true);
    expect(refused._meta?.["cubby/error"]).toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    expect(refused.structuredContent).toBeUndefined();
    expect(await readBookRows()).toEqual(joinedRows);
  });

  it("refuses the Undo once the spending was edited", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const paid = await w.charge();
    await w.reconcile(paid);
    const fold = await readFold(order.shortcode);
    const { expectedState } = await preview(fold);
    await getDb(ctx.db)
      .update(expense)
      .set({ lineBasis: "item_line" })
      .where(eq(expense.purchaseId, order.id));
    const editedRows = await readBookRows();
    const refused = await undo(fold, expectedState);
    expect(refused.isError).toBe(true);
    expect(await readBookRows()).toEqual(editedRows);
    expect(await w.books(paid)).toEqual({
      held: [{ purchaseId: order.id, cents: 4200n }],
      purchases: 1,
    });
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([4200]);
  });

  it.each<[string, (w: World) => Promise<unknown>, string?]>([
    ["a second open order", (w) => w.order("SYNTH-OPEN-2")],
    [
      "another Purchase of that member",
      (w) => w.order("SYNTH-PAID", { statedTotal: 9900n }),
    ],
    ["a posted refund", (w) => w.charge({ kind: "refund", amount: -1500n })],
    ["another unbooked charge", (w) => w.charge({ amount: 1800n })],
    [
      "an unbooked charge spelled differently",
      (w) =>
        w.charge({
          amount: 1800n,
          merchant: "Synthetic-Service  Merchant",
        }),
    ],
    [
      "an unbooked charge that names a store and city",
      (w) =>
        w.charge({
          amount: 1800n,
          merchant: `${w.vendor.name}.com #0412 Springfield`,
        }),
    ],
    ["a charge long before the order", async () => {}, "2026-09-25"],
  ])("asks instead of joining beside %s", async (_name, beside, date) => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    await beside(w);
    const paid = await w.charge(
      date ? { transactionDate: date, postedDate: date } : {},
    );
    const { purchases } = await w.books(paid);
    await w.reconcile(paid);
    expect(await w.books(paid)).toEqual({ held: [], purchases });
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([]);
    const cards = await openQuestions();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.metadata?.unrankedActions).toBe(true);
  });

  it.each([
    ["merge_same", 1],
    ["keep_distinct", 2],
  ] as const)("settles a question answered %s", async (choice, purchases) => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const early = "2026-09-25";
    const paid = await w.charge({ transactionDate: early, postedDate: early });
    await w.reconcile(paid);
    const [card] = await openQuestions();
    await answer(card!, choice);
    const after = await w.books(paid);
    expect(after).toMatchObject({ held: [{ cents: 4200n }], purchases });
    expect(after.held[0]!.purchaseId === order.id).toBe(purchases === 1);
    expect(await openQuestions()).toEqual([]);
    expect(
      (await readLiveDuplicateFold(ctx.db, order.shortcode)) === null,
    ).toBe(purchases === 2);
  });

  it.each<
    [string, (w: World) => Promise<Partial<typeof purchase.$inferInsert>>]
  >([
    [
      "a sibling Vendor",
      async () => ({
        vendorId: (
          await insertFieldsFixture(ctx.db, "vendor", {
            name: "Synthetic sibling merchant",
          })
        ).id,
      }),
    ],
    [
      "another member",
      async () => ({
        purchaserOverrideId: (
          await insertFieldsFixture(ctx.db, "ledgerParty", {
            name: "Synthetic other member",
            kind: "member",
          })
        ).id,
      }),
    ],
    ["another month", async () => ({ date: "2026-09-01" })],
  ])("books apart from an order of %s", async (_name, own) => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1", await own(w));
    const paid = await w.charge();
    await w.reconcile(paid);
    expect(await w.books(paid)).toMatchObject({
      held: [{ cents: 4200n }],
      purchases: 2,
    });
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([]);
  });

  /** A notice of this order, linked to it. */
  const linkMail = async (
    w: World,
    order: { id: PurchaseId },
    payload: object = {},
  ) => {
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      vendorId: w.vendor.id,
      messageId: "synthetic-shipped",
      checksum: "c".repeat(64),
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "shipped",
        orderId: "SYNTH-OPEN-1",
        sourceKey: "synthetic-shipped-event",
        payload,
      })
      .returning();
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event!.id,
        purchaseId: order.id,
        decision: "linked",
        evidenceChecksum: mail.rawChecksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );
  };

  it("knows the order's member from its mail, and asks when nothing names one", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1", { purchaserOverrideId: null });
    const paid = await w.charge();
    await w.reconcile(paid);
    expect((await w.books(paid)).held).toEqual([]);
    expect(await openQuestions()).toHaveLength(1);

    await linkMail(w, order);
    await w.reconcile(paid);
    expect((await w.books(paid)).held).toEqual([
      { purchaseId: order.id, cents: 4200n },
    ]);
  });

  it("never lets two charges arriving together both join", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const pair = [await w.charge(), await w.charge({ amount: 1800n })];
    await Promise.all(pair.map(w.reconcile));
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([]);
    expect((await w.books(pair[0]!)).purchases).toBe(1);
  });

  it.each([
    ["the same total", 42, true],
    ["another total", 55, true],
    ["the same total", 42, false],
    ["another total", 55, false],
  ])(
    "meets %s $%i printed later (by mail: %s)",
    async (_name, total, byMail) => {
      const w = await world();
      const order = await w.order("SYNTH-OPEN-1");
      const paid = await w.charge();
      await w.reconcile(paid);
      const fold = await readFold(order.shortcode);
      const outcome = await printLater(w, total, byMail);
      const conflicts = total !== 42;
      expect(outcome).toBe(conflicts ? "conflict" : "updated");

      expect(await w.books(paid)).toEqual({
        held: [{ purchaseId: order.id, cents: 4200n }],
        purchases: 1,
      });
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual(
        conflicts ? [4200] : [1200, 3000],
      );
      // A total that disagrees changes no money and stays with the member.
      expect(await reviewsOf(w)).toEqual(conflicts ? [order.shortcode] : []);
      expect((await discoverFold(order.shortcode)).structuredContent).toEqual({
        reconcileId: conflicts ? fold.reconcileId : null,
      });
      if (!conflicts) return;
      // The other total shows the join was wrong, so its Undo still works.
      const undone = await previewAndUndo(fold);
      expect(undone.isError).toBeFalsy();
      expect(await w.books(paid)).toMatchObject({
        held: [{ cents: 4200n }],
        purchases: 2,
      });
    },
  );

  it("holds a direct booking until the member names or rejects the order", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const paid = await w.charge();
    const input = {
      transactionId: paid.shortcode,
      vendorId: w.vendor.shortcode,
    };
    const preview = (own: object = {}) =>
      previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({ ...input, ...own }),
      );
    const held = await preview();
    expect(held.openOrders).toEqual([order.shortcode]);
    await expect(
      commitFinancialBooking(ctx.db, held, ctx.actor),
    ).rejects.toThrow(order.shortcode);
    expect(
      await previewFinancialBookingBatch(ctx.db, {
        items: [financialBookingInput.parse(input)],
      }),
    ).toMatchObject({ ready: false, items: [{ status: "refused" }] });

    const rejected = await preview({ rejectedPurchaseIds: [order.shortcode] });
    expect(rejected.openOrders).toBeUndefined();
    const chosen = await preview({ purchaseId: order.shortcode });
    await commitFinancialBooking(ctx.db, chosen, ctx.actor);
    expect(await w.books(paid)).toEqual({
      held: [{ purchaseId: order.id, cents: 4200n }],
      purchases: 1,
    });
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).not.toBeNull();
  });

  const answer = async (
    question: Awaited<ReturnType<typeof openQuestions>>[number],
    kind: "merge_same" | "keep_distinct",
  ) =>
    answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: question.id,
        actionId: question.actions.find((action) => action.kind === kind)!.id,
      },
      { memberPartyId: question.memberPartyId },
    );

  it.each([
    ["the household's card", null, true],
    ["the member's own card", "own", true],
    ["a card, after a direct booking of the first,", "own", false],
  ])("books the second charge of %s apart", async (_name, holder, asked) => {
    const w = await world();
    await getDb(ctx.db)
      .update(financialAccount)
      .set({ ledgerPartyId: holder ? w.party.id : null })
      .where(eq(financialAccount.id, w.card.id));
    const order = await w.order("SYNTH-OPEN-1");
    const first = await w.charge();
    const second = await w.charge({
      amount: 1800n,
      transactionDate: "2026-10-05",
      postedDate: "2026-10-05",
    });
    await w.reconcile(first);
    await w.reconcile(second);
    const questions = await openQuestions();
    expect(questions).toHaveLength(2);
    if (asked)
      await answer(
        questions.find((row) => row.primaryEntityId === first.id)!,
        "merge_same",
      );
    else
      await bookFinancialTransaction(
        ctx.db,
        financialBookingInput.parse({
          transactionId: first.shortcode,
          purchaseId: order.shortcode,
        }),
        ctx.actor,
      );
    expect((await w.books(first)).held).toEqual([
      { purchaseId: order.id, cents: 4200n },
    ]);
    const apart = await w.books(second);
    expect(apart).toMatchObject({ held: [{ cents: 1800n }], purchases: 2 });
    expect(apart.held[0]!.purchaseId).not.toBe(order.id);
    expect(await openQuestions()).toEqual([]);
  });

  it.each([[[0, 1]], [[1, 0]]])(
    "books a batch in the order %j that names the order once and rejects it once",
    async (sequence) => {
      const w = await world();
      await getDb(ctx.db)
        .update(financialAccount)
        .set({ ledgerPartyId: null })
        .where(eq(financialAccount.id, w.card.id));
      const order = await w.order("SYNTH-OPEN-1");
      const pair = [await w.charge(), await w.charge({ amount: 1800n })];
      for (const row of pair) await w.reconcile(row);
      expect(await openQuestions()).toHaveLength(2);
      const inputs = [
        {
          transactionId: pair[0]!.shortcode,
          purchaseId: order.shortcode,
        },
        {
          transactionId: pair[1]!.shortcode,
          vendorId: w.vendor.shortcode,
          purchaserId: w.party.shortcode,
          rejectedPurchaseIds: [order.shortcode],
        },
      ];
      const { ready, items } = await previewFinancialBookingBatch(ctx.db, {
        items: sequence.map((at) => financialBookingInput.parse(inputs[at])),
      });
      expect(ready).toBe(true);
      const result = await commitFinancialBookingBatch(
        ctx.db,
        {
          items: items.flatMap((item) =>
            item.status === "ready" ? [item.preview] : [],
          ),
        },
        ctx.actor,
      );
      expect(result).toMatchObject({
        status: "committed",
        items: sequence.map((at, index) => ({
          index,
          transactionId: pair[at]!.shortcode,
          outcome: "booked",
        })),
      });
      expect((await w.books(pair[0]!)).held).toEqual([
        { purchaseId: order.id, cents: 4200n },
      ]);
      expect(await w.books(pair[1]!)).toMatchObject({
        held: [{ cents: 1800n }],
        purchases: 2,
      });
      expect(await openQuestions()).toEqual([]);
    },
  );

  it.each<
    [
      string,
      (w: World, paid: Awaited<ReturnType<World["charge"]>>) => Promise<void>,
    ]
  >([
    [
      "an Undo",
      async (w, paid) => {
        const order = await w.order("SYNTH-OPEN-1");
        await w.reconcile(paid);
        const undone = await previewAndUndo(await readFold(order.shortcode));
        expect(undone.isError).toBeFalsy();
      },
    ],
    [
      "None of these",
      async (w, paid) => {
        await w.order("SYNTH-OPEN-1", { purchaserOverrideId: null });
        await w.reconcile(paid);
        const [question] = await openQuestions();
        await answer(question!, "keep_distinct");
      },
    ],
    [
      "a direct booking that rejects the order",
      async (w, paid) => {
        const order = await w.order("SYNTH-OPEN-1", {
          purchaserOverrideId: null,
        });
        await w.reconcile(paid);
        expect(await openQuestions()).toHaveLength(1);
        await bookFinancialTransaction(
          ctx.db,
          financialBookingInput.parse({
            transactionId: paid.shortcode,
            vendorId: w.vendor.shortcode,
            rejectedPurchaseIds: [order.shortcode],
          }),
          ctx.actor,
        );
      },
    ],
  ])(
    "stays apart after %s, also when the total agrees",
    async (_name, part) => {
      const w = await world();
      const paid = await w.charge();
      await part(w, paid);
      expect(await openQuestions()).toEqual([]);
      const apart = await w.books(paid);
      expect(apart).toMatchObject({ held: [{ cents: 4200n }], purchases: 2 });
      expect(await printLater(w, 42)).toBe("updated");
      expect(await convergeFinanceDuplicatesPage(ctx.db)).toMatchObject({
        merged: 0,
      });
      expect(await w.books(paid)).toEqual(apart);
    },
  );

  describe("booked before its order's mail came", () => {
    const booked = (
      w: World,
      date = "2026-10-02",
      own: Partial<typeof purchase.$inferInsert> = {},
      amount = 4.2,
    ) =>
      bookedChargeFixture(ctx.db, ctx.actor, {
        party: w.party,
        vendor: w.vendor,
        amount,
        date,
        own,
      });
    /** What Cubby read in the order's own mail. */
    const read = (
      w: World,
      order: { id: PurchaseId },
      printed: {
        total?: number;
        payments?: { amount: number }[];
        currency?: string;
      },
    ) =>
      getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          vendorId: w.vendor.id,
          orderKey: order.id,
          purchaseId: order.id,
          sourceKind: "mail_message",
          sourceExternalKey: `synthetic:${crypto.randomUUID()}`,
          ledgerPartyId: w.party.id,
          checksum: "f".repeat(64),
          contentFingerprint: "f".repeat(64),
          productBindings: [],
          factKeys: [],
          extraction: {
            status: "needs_review",
            reason: "missing_total",
            detail: "Synthetic mail without a labelled total.",
            candidate: {
              orderId: "SYNTH-OPEN-1",
              orderedAt: ORDERED,
              merchant: w.vendor.name,
              currency: printed.currency ?? "USD",
              printedGrandTotal: printed.total ?? null,
              lines: [],
              payments: printed.payments ?? [],
            },
          },
        });
    const sweep = () => convergeFinanceDuplicatesPage(ctx.db);
    const aWeekPasses = () =>
      getDb(ctx.db)
        .update(needsYouQuestion)
        .set({ updatedAt: new Date(Date.now() - 8 * 86_400_000) });
    const live = async () =>
      (
        await getDb(ctx.db)
          .select({ id: purchase.id })
          .from(purchase)
          .where(isNull(purchase.deletedAt))
      )
        .map(({ id }) => id)
        .toSorted();
    const changeExpenses = async (
      purchaseId: PurchaseId,
      values: Partial<typeof expense.$inferInsert>,
    ) => {
      const [line] = await getDb(ctx.db)
        .update(expense)
        .set(values)
        .where(eq(expense.purchaseId, purchaseId))
        .returning();
      await logAuditEntry(ctx.db, ctx.actor, {
        entityKind: "expense",
        entityId: line!.id,
        action: "update",
        changes: { name: { from: "Synthetic", to: "Synthetic present" } },
      });
    };

    const labels = (question: { actions: { label: string }[] } | undefined) =>
      question?.actions.map(({ label }) => label);
    /** The names a bank statement gives a booked charge. */
    const printOn = (
      lump: { id: PurchaseId },
      texts: { merchant?: string; rawDescription?: string },
    ) =>
      getDb(ctx.db)
        .update(financialTransaction)
        .set(texts)
        .where(
          inArray(
            financialTransaction.id,
            getDb(ctx.db)
              .select({ id: financialTransactionAllocation.transactionId })
              .from(financialTransactionAllocation)
              .where(eq(financialTransactionAllocation.purchaseId, lump.id)),
          ),
        );
    const press = async () => answer((await openQuestions())[0]!, "merge_same");
    const undoJoin = async (order: { shortcode: PurchaseShortcode }) =>
      previewAndUndo(await readFold(order.shortcode));
    /** All that a join could change, but for when it was written. */
    const books = async () => {
      const db = getDb(ctx.db);
      const all = await Promise.all([
        db.select().from(purchase),
        db.select().from(expense),
        db.select().from(expenseAttribution),
        db.select().from(financialTransactionAllocation),
        db
          .select()
          .from(entityAttachment)
          .where(isNull(entityAttachment.deletedAt)),
        db.select().from(shipment).where(isNull(shipment.deletedAt)),
      ]);
      return all.map((rows) =>
        rows
          .map((row) => ({ ...row, updatedAt: null, readSnapshot: null }))
          .toSorted((a, b) => a.id.localeCompare(b.id)),
      );
    };

    const linkOrderKeyMail = async (
      w: World,
      target: { id: PurchaseId },
      orderKey: string,
      suffix = "1",
      options?: {
        eventOrderId?: string | null;
        staleMailKeysChecksum?: boolean;
      },
    ) => {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: w.party.id,
        vendorId: w.vendor.id,
        messageId: `synthetic-corroborated-${suffix}`,
        checksum: suffix.padStart(64, "c"),
        orderKeys: [orderKey],
      });
      if (options?.staleMailKeysChecksum) {
        await getDb(ctx.db)
          .update(email)
          .set({ mailKeysChecksum: "0".repeat(64) })
          .where(eq(email.orderMailId, mail.id));
      }
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: mail.id,
          event: "delivered",
          orderId: options?.eventOrderId ?? null,
          sourceKey: `synthetic-corroborated-event-${suffix}`,
          payload: {},
        })
        .returning();
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event!.id,
          purchaseId: target.id,
          decision: "linked",
          evidenceChecksum: mail.rawChecksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
        },
        "automatic",
      );
      return mail;
    };

    it.each<[string, Parameters<typeof read>[2] | null]>([
      ["no mail", null],
      ["two totals", { total: 9, payments: [{ amount: 4.2 }] }],
      ["euros", { total: 4.2, currency: "EUR" }],
    ])(
      "stays silent beside %s when no charge has order corroboration",
      async (_name, printed) => {
        const w = await world();
        const lump = await booked(w);
        const order = await w.order("SYNTH-OPEN-1");
        if (printed) await read(w, order, printed);
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
        expect(await openQuestions()).toEqual([]);
        expect(await live()).toEqual([lump.id, order.id].toSorted());
      },
    );

    it.each<[string, Parameters<typeof read>[2], string, string]>([
      [
        "a total",
        { total: 4.2 },
        "Its mail gives a total of $4.20.",
        ", the total in its mail",
      ],
      [
        "one payment",
        { payments: [{ amount: 4.2 }] },
        "Its mail gives a total of $4.20.",
        ", the total in its mail",
      ],
    ])(
      "asks once as missing_fact beside %s, joins on a press, and stays apart after Undo",
      async (_name, printed, told, mark) => {
        const w = await world();
        const lump = await booked(w);
        const order = await w.order("SYNTH-OPEN-1");
        await read(w, order, printed);
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
        expect(await live()).toEqual([lump.id, order.id].toSorted());
        const [card] = await openQuestions();
        expect(card!.urgency).toBe("missing_fact");
        expect(card!.metadata?.unrankedActions).toBe(true);
        expect(card!.prompt).toContain("SYNTH-OPEN-1");
        expect(card!.prompt).toContain(told);
        expect(labels(card)).toEqual([
          `Paid by $4.20 on 2026-10-02${mark}`,
          "None of these",
        ]);

        await press();
        expect(await openQuestions()).toEqual([]);
        expect(await live()).toEqual([order.id]);
        expect(await liveExpenseCents(ctx.db, order.id)).toEqual([420]);

        expect((await undoJoin(order)).isError).toBeFalsy();
        expect(await live()).toEqual([lump.id, order.id].toSorted());
        expect(await liveExpenseCents(ctx.db, lump.id)).toEqual([420]);
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      },
    );

    it.each([
      { merchant: "SYNTHETIC ORDER #R700100200" },
      { rawDescription: "SYNTHETIC ORDER #R700100200" },
    ])(
      "offers only statement-corroborated or exact-total charges and puts statement match first: %j",
      async (texts) => {
        const w = await world();
        await booked(w);
        await booked(w, "2026-10-03", {}, 9);
        await printOn(await booked(w, "2026-10-09", {}, 15), texts);
        const order = await w.order("R700100200");
        await sweep();
        const [firstCard] = await openQuestions();
        expect(firstCard!.urgency).toBe("missing_fact");
        expect(firstCard!.metadata?.unrankedActions).toBeUndefined();
        expect(labels(firstCard)).toEqual([
          "Paid by $15.00 on 2026-10-09, matching this order",
          "None of these",
        ]);
        await read(w, order, { total: 9 });
        await sweep();
        const [secondCard] = await openQuestions();
        expect(secondCard!.metadata?.unrankedActions).toBe(true);
        expect(labels(secondCard)).toEqual([
          "Paid by $15.00 on 2026-10-09 (mail says $9.00)",
          "Paid by $9.00 on 2026-10-03, the total in its mail",
          "None of these",
        ]);
      },
    );

    /** The parcel's own source names the retired donor Purchase again. */
    const reportDonorParcel = (parcelId: string, donorId: string) =>
      recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/folded",
            externalKey: "synthetic:folded-parcel",
            capturedAt: "2026-10-12T09:00:00Z",
            content: "Synthetic folded parcel status",
          },
          purchaseId: parseShortcodeFor("purchase", donorId),
          shipments: [
            {
              shipmentId: parseShortcodeFor("shipment", parcelId),
              sourceShipmentKey: "pkg-1",
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: null,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: "scan-1",
                  kind: "in_transit",
                  timeBasis: "stated_event",
                  time: { kind: "date", value: "2026-10-11" },
                  rawStatus: "Synthetic transit",
                  location: null,
                  carrierId: null,
                  carrierName: null,
                  trackingNumber: null,
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
    const parcelPurchase = async (id: typeof shipment.$inferSelect.id) =>
      (
        await getDb(ctx.db)
          .select({ purchaseId: shipment.purchaseId })
          .from(shipment)
          .where(eq(shipment.id, id))
      )[0]?.purchaseId;

    it("folds a corroborated donor carrying a shipment, ignores unrelated charges, undoes cleanly, and resolves re-observed shipments to the order", async () => {
      const w = await world();
      const corroborated = await booked(w, "2026-10-03", {}, 31.4);
      const unrelated = await booked(w, "2026-10-11", {}, 19.5);
      const order = await w.order("SYNTH-SPLIT-1");
      await read(w, order, { total: 31.75 });
      await linkOrderKeyMail(w, corroborated, "SYNTH-SPLIT-1", "split");
      const parcel = await insertFieldsFixture(ctx.db, "shipment", {
        name: "Synthetic parcel",
        purchaseId: corroborated.id,
        purpose: "incoming",
        orderId: null,
      });

      const before = await books();
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
      expect(card!.urgency).toBe("missing_fact");
      expect(card!.metadata?.unrankedActions).toBeUndefined();
      expect(card!.metadata?.ambiguityReasons).toEqual([]);
      expect(labels(card)).toEqual([
        "Paid by $31.40 on 2026-10-03 (mail says $31.75)",
        "None of these",
      ]);

      await press();
      expect(await openQuestions()).toEqual([]);
      expect(await live()).toEqual([order.id, unrelated.id].toSorted());
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([3140]);
      const [movedParcel] = await getDb(ctx.db)
        .select({ purchaseId: shipment.purchaseId })
        .from(shipment)
        .where(eq(shipment.id, parcel.id));
      expect(movedParcel?.purchaseId).toBe(order.id);

      // Evidence naming the retired donor never moves the parcel back to it.
      await expect(
        reportDonorParcel(parcel.shortcode, corroborated.shortcode),
      ).rejects.toThrow("merged into");
      expect(await parcelPurchase(parcel.id)).toBe(order.id);

      // Undo restores both the donor purchase and its moved shipment cleanly.
      expect((await undoJoin(order)).isError).toBeFalsy();
      expect(await books()).toEqual(before);
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
    });

    it("fails closed when replaying a donor shipment after the surviving order was deleted", async () => {
      const w = await world();
      const corroborated = await booked(w, "2026-10-03", {}, 31.4);
      const order = await w.order("SYNTH-DELETED-SURVIVOR");
      await linkOrderKeyMail(
        w,
        corroborated,
        "SYNTH-DELETED-SURVIVOR",
        "del-surv",
      );
      const parcel = await insertFieldsFixture(ctx.db, "shipment", {
        name: "Synthetic folded parcel",
        purchaseId: corroborated.id,
        purpose: "incoming",
        orderId: null,
      });

      await sweep();
      await press();
      const deletedAt = new Date();
      await getDb(ctx.db)
        .update(purchase)
        .set({ deletedAt })
        .where(eq(purchase.id, order.id));
      await getDb(ctx.db)
        .update(entityIdentity)
        .set({ deletedAt })
        .where(eq(entityIdentity.id, order.id));
      await expect(
        reportDonorParcel(parcel.shortcode, corroborated.shortcode),
      ).rejects.toThrow("Purchase not found");
      expect(await parcelPurchase(parcel.id)).toBe(order.id);
    });

    it("refuses Undo when a survivor parcel later references a folded donor expense", async () => {
      const w = await world();
      const corroborated = await booked(w, "2026-10-03", {}, 31.4);
      const order = await w.order("SYNTH-UNDO-PARCEL");
      await linkOrderKeyMail(w, corroborated, "SYNTH-UNDO-PARCEL", "undo-p");
      const survivorParcel = await insertFieldsFixture(ctx.db, "shipment", {
        name: "Order parcel",
        purchaseId: order.id,
        purpose: "incoming",
        orderId: "SYNTH-UNDO-PARCEL",
      });

      await sweep();
      await press();
      const fold = await readFold(order.shortcode);
      const { expectedState } = await preview(fold);
      const [movedExpense] = await getDb(ctx.db)
        .select({ id: expense.id })
        .from(expense)
        .where(and(eq(expense.purchaseId, order.id), notDeleted(expense)));
      expect(movedExpense).toBeDefined();

      const itemProduct = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic parcel item",
      });
      await getDb(ctx.db).insert(shipmentItem).values({
        shipmentId: survivorParcel.id,
        productId: itemProduct.id,
        expenseId: movedExpense!.id,
        quantity: 1,
      });

      const undone = await undo(fold, expectedState);
      expect(undone.isError).toBe(true);
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([3140]);
    });

    const pinShipment = async (
      shipmentId: typeof shipment.$inferSelect.id,
      purchaseId: PurchaseId,
    ) => {
      const [pin] = await getDb(ctx.db)
        .insert(decision)
        .values({
          channel: "assignment",
          subject: `shipment:${shipmentId}`,
          slot: "purchaseId",
          field: "purchaseId",
          kind: "set",
          value: purchaseId,
          actorKind: "member",
          actorId: ctx.actor.userId,
        })
        .returning({ id: decision.id });
      return pin!;
    };

    it("suppresses weaker uncorroborated charges when a corroborated candidate is blocked from folding, even on an already-open card", async () => {
      const w = await world();
      const corroborated = await booked(w, "2026-10-03", {}, 31.75);
      const amountOnly = await booked(w, "2026-10-10", {}, 31.75);
      const order = await w.order("SYNTH-BLOCKED-1");
      await read(w, order, { total: 31.75 });
      await linkOrderKeyMail(w, corroborated, "SYNTH-BLOCKED-1", "blocked");
      const parcel = await insertFieldsFixture(ctx.db, "shipment", {
        name: "Member-pinned parcel",
        purchaseId: corroborated.id,
        purpose: "incoming",
        orderId: null,
      });

      // Open the card while both candidates can still fold.
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [openCard] = await openQuestions();
      expect(openCard!.actions).toHaveLength(3);
      const amountOnlyAction = openCard!.actions[1]!;
      expect(amountOnlyAction.label).toContain("2026-10-10");

      // Pinning the corroborated donor's shipment blocks folding it. Answering
      // the already-open card with the weaker amount-only candidate must fail
      // and clear the open card instead of folding the weaker charge.
      const pin = await pinShipment(parcel.id, corroborated.id);

      await expect(
        answerNeedsYouQuestion(
          ctx.db,
          ctx.actor,
          { questionId: openCard!.id, actionId: amountOnlyAction.id },
          { memberPartyId: w.party.id },
        ),
      ).rejects.toThrow(/changed/i);

      expect(await openQuestions()).toEqual([]);
      expect(await live()).toEqual(
        [corroborated.id, amountOnly.id, order.id].toSorted(),
      );
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });

      // Removing the temporary pin lets a later sweep reopen the card even
      // though the underlying reviewDigest is unchanged.
      await getDb(ctx.db).delete(decision).where(eq(decision.id, pin.id));
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [reopened] = await openQuestions();
      expect(reopened!.actions).toHaveLength(3);
    });

    it("rejects a stale None-of-these action after a refreshed card adds a newly unblocked candidate", async () => {
      const w = await world();
      const shown = await booked(w, "2026-10-03", {}, 31.75);
      const blocked = await booked(w, "2026-10-05", {}, 31.75);
      const order = await w.order("SYNTH-STALE-NONE");
      await read(w, order, { total: 31.75 });
      const parcel = await insertFieldsFixture(ctx.db, "shipment", {
        name: "Temporarily pinned parcel",
        purchaseId: blocked.id,
        purpose: "incoming",
        orderId: null,
      });
      // Pin the second candidate's shipment so rehearsal blocks it without changing reviewDigest.
      const pin = await pinShipment(parcel.id, blocked.id);

      await sweep();
      const [initialCard] = await openQuestions();
      expect(initialCard!.actions).toHaveLength(2);
      const staleNoneAction = initialCard!.actions.find(
        (action) => action.kind === "keep_distinct",
      )!;

      // Unpin the parcel and refresh the card in place (identical reviewDigest,
      // expanded offered candidate set).
      await getDb(ctx.db).delete(decision).where(eq(decision.id, pin.id));
      await openGroupedDuplicateSettlementReview(ctx.db, order.id);
      const [refreshedCard] = await openQuestions();
      expect(refreshedCard!.id).toBe(initialCard!.id);
      const initialReviewKey =
        initialCard!.metadata?.duplicateSettlementReviewKey;
      expect(initialReviewKey).toMatch(/\S/u);
      expect(refreshedCard!.metadata?.duplicateSettlementReviewKey).toBe(
        initialReviewKey,
      );
      expect(refreshedCard!.actions).toHaveLength(3);

      // Submitting the stale None-of-these action ID from before the refresh must fail
      // so the newly unblocked charge is never silently rejected unseen.
      await expect(
        answerNeedsYouQuestion(
          ctx.db,
          ctx.actor,
          { questionId: initialCard!.id, actionId: staleNoneAction.id },
          { memberPartyId: w.party.id },
        ),
      ).rejects.toThrow(/no longer offered/i);
      expect(await openQuestions()).toHaveLength(1);
      expect(await live()).toEqual([shown.id, blocked.id, order.id].toSorted());
    });

    const addAuditedBeneficiary = async (
      purchaseId: PurchaseId,
      party: World["party"],
    ) => {
      const [line] = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)));
      expect(line).toBeDefined();
      await getDb(ctx.db).insert(expenseAttribution).values({
        expenseId: line!.id,
        role: "beneficiary",
        ledgerPartyId: party.id,
        weight: 1,
      });
      await logAuditEntry(ctx.db, ctx.actor, {
        entityKind: "expense",
        entityId: line!.id,
        action: "update",
        changes: {
          beneficiaries: {
            from: [],
            to: [{ partyId: party.shortcode, weight: 1 }],
          },
        },
      });
      return line!;
    };

    it("itemizes a folded empty-order bank lump whose only edit is beneficiaries, copies attribution, suppresses stale fold undo, and records reversible itemization undo", async () => {
      const w = await world();
      const donor = await booked(w, "2026-10-03", {}, 42.5);
      const order = await w.order("SYNTH-FOLD-ATTR-1");
      await linkOrderKeyMail(w, donor, "SYNTH-FOLD-ATTR-1", "attr-fold");

      // Member set household attribution (`beneficiaries`) on the bank lump.
      await addAuditedBeneficiary(donor.id, w.party);

      // Fold the attributed bank lump into the empty order via grouped settlement.
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      await press();
      expect(
        await readLiveDuplicateFold(ctx.db, order.shortcode),
      ).not.toBeNull();

      // A balanced receipt for the same order replaces the folded lump, copies
      // beneficiaries onto every created line, suppresses stale fold undo, and
      // records a dependency-tested itemization undo receipt.
      const ingested = await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        w.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: w.vendor.shortcode,
              targetPurchaseId: order.shortcode,
              source: { externalKey: "synthetic:fold-attr:1" },
              orderId: "SYNTH-FOLD-ATTR-1",
              orderedAt: ORDERED,
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 42.5,
              lines: [
                {
                  title: "Synthetic Wrench",
                  quantity: 1,
                  costType: "tools",
                  lineKind: "principal",
                  amount: 39,
                },
                {
                  title: "Sales tax",
                  quantity: 1,
                  costType: "tools",
                  lineKind: "tax",
                  amount: 3.5,
                },
              ],
              payments: [],
            },
          ],
        }),
      );
      const [ingestedObs] = await getDb(ctx.db)
        .select()
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.id, ingested.items[0]!.observationId));
      const [settled] = await settleOrderEvidence(ctx.db, [ingestedObs!], {
        actor: ctx.actor,
      });
      expect(settled).toMatchObject({
        status: "settled",
        purchaseId: order.id,
        result: { kind: "enriched_bank_purchase" },
      });
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([350, 3900]);

      const itemizedRows = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, order.id), notDeleted(expense)));
      expect(itemizedRows.every((row) => row.lineBasis === "item_line")).toBe(
        true,
      );
      const copiedShares = await getDb(ctx.db)
        .select()
        .from(expenseAttribution)
        .where(
          and(
            inArray(
              expenseAttribution.expenseId,
              itemizedRows.map((row) => row.id),
            ),
            notDeleted(expenseAttribution),
          ),
        );
      expect(copiedShares).toHaveLength(2);
      expect(
        copiedShares.every((share) => share.ledgerPartyId === w.party.id),
      ).toBe(true);

      // Stale grouped-fold undo must be hidden; itemization undo must exist and work.
      expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();
      const itemizations = await readItemizations(ctx.db, order.id);
      expect(itemizations).toHaveLength(1);
      await undoPurchaseItemization(ctx.db, ctx.actor, {
        purchaseId: order.id,
        receiptRef: itemizations[0]!.receipt.receiptRef,
      });
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([4250]);
      // Tombstoned itemization children invalidate the earlier grouped fold digest,
      // so stale grouped-fold undo remains hidden after itemization undo.
      expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();

      // A real non-KEPT_FIELDS member edit (renaming the lump) still blocks replacement.
      const order2 = await w.order("SYNTH-FOLD-EDIT-2");
      const donor2 = await booked(w, "2026-10-04", {}, 29.0);
      await linkOrderKeyMail(w, donor2, "SYNTH-FOLD-EDIT-2", "edit-fold");
      const [donor2Expense] = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, donor2.id), notDeleted(expense)));
      await logAuditEntry(ctx.db, ctx.actor, {
        entityKind: "expense",
        entityId: donor2Expense!.id,
        action: "update",
        changes: { name: { from: "Synthetic", to: "Synthetic present" } },
      });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      await press();
      const blocked = await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        w.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: w.vendor.shortcode,
              targetPurchaseId: order2.shortcode,
              source: { externalKey: "synthetic:fold-edit:2" },
              orderId: "SYNTH-FOLD-EDIT-2",
              orderedAt: ORDERED,
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 29,
              lines: [
                {
                  title: "Synthetic Socket",
                  quantity: 1,
                  costType: "tools",
                  lineKind: "principal",
                  amount: 29,
                },
              ],
              payments: [],
            },
          ],
        }),
      );
      const [blockedObs] = await getDb(ctx.db)
        .select()
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.id, blocked.items[0]!.observationId));
      const [blockedOutcome] = await settleOrderEvidence(
        ctx.db,
        [blockedObs!],
        { actor: ctx.actor },
      );
      expect(blockedOutcome).toMatchObject({
        status: "conflict",
        result: { kind: "conflict" },
      });

      // Direct reconcilePurchaseOrder without a lump-replacement undo recorder
      // must fail closed on a joined charge instead of replacing without undo.
      const order3 = await w.order("SYNTH-NO-RECORDER-3");
      const donor3 = await booked(w, "2026-10-05", {}, 19.0);
      await linkOrderKeyMail(w, donor3, "SYNTH-NO-RECORDER-3", "no-rec");
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      await press();
      const noRecIngested = await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        w.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: w.vendor.shortcode,
              targetPurchaseId: order3.shortcode,
              source: { externalKey: "synthetic:no-rec:3" },
              orderId: "SYNTH-NO-RECORDER-3",
              orderedAt: ORDERED,
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 19,
              lines: [
                {
                  title: "Synthetic Bolt",
                  quantity: 1,
                  costType: "tools",
                  lineKind: "principal",
                  amount: 19,
                },
              ],
              payments: [],
            },
          ],
        }),
      );
      const directOutcome = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: noRecIngested.items[0]!.observationId },
        { actor: ctx.actor },
      );
      expect(directOutcome).toMatchObject({ kind: "conflict" });
      expect(await liveExpenseCents(ctx.db, order3.id)).toEqual([1900]);

      // Preexisting tombstones on an empty order before the fold must not hide
      // a valid grouped fold undo button.
      const order4 = await w.order("SYNTH-PRE-TOMB-4");
      const [oldTomb] = await createPurchaseEventRecords(
        ctx.db,
        "expense",
        [
          {
            purchaseId: order4.id,
            name: "Earlier tombstoned line",
            cost: 1200n,
            date: ORDERED,
            lineBasis: "item_line",
            lineKind: "principal",
            costType: "materials",
            economicRole: "vendor",
          },
        ],
        ctx.actor,
      );
      await getDb(ctx.db)
        .update(expense)
        .set({ deletedAt: new Date(Date.now() - 60_000) })
        .where(eq(expense.id, oldTomb!.id));
      const donor4 = await booked(w, "2026-10-06", {}, 15.0);
      await linkOrderKeyMail(w, donor4, "SYNTH-PRE-TOMB-4", "pre-tomb");
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      await press();
      expect(
        await readLiveDuplicateFold(ctx.db, order4.shortcode),
      ).not.toBeNull();

      // Bank-first purchase without an order number whose only member edit is
      // beneficiaries: direct reconcilePurchaseOrder without a recorder must
      // fail closed, while settleOrderEvidence replaces it with a recorded
      // itemization undo receipt.
      const bankFirst = await booked(w, "2026-10-07", {}, 24.0);
      await addAuditedBeneficiary(bankFirst.id, w.party);
      const bankFirstIngested = await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        w.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: w.vendor.shortcode,
              source: { externalKey: "synthetic:bank-first-attr:1" },
              orderId: "SYNTH-BANK-FIRST-1",
              orderedAt: "2026-10-07",
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 24,
              lines: [
                {
                  title: "Synthetic Clamp",
                  quantity: 1,
                  costType: "tools",
                  lineKind: "principal",
                  amount: 24,
                },
              ],
              payments: [],
            },
          ],
        }),
      );
      const bankFirstNoRec = await reconcilePurchaseOrder(
        ctx.db,
        {
          kind: "order",
          observationId: bankFirstIngested.items[0]!.observationId,
        },
        { actor: ctx.actor },
      );
      expect(bankFirstNoRec).toMatchObject({ kind: "conflict" });
      expect(await liveExpenseCents(ctx.db, bankFirst.id)).toEqual([2400]);

      // Retrying the exact same linked observation without a recorder routes
      // through existing_order and must still fail closed.
      const bankFirstRetryNoRec = await reconcilePurchaseOrder(
        ctx.db,
        {
          kind: "order",
          observationId: bankFirstIngested.items[0]!.observationId,
        },
        { actor: ctx.actor },
      );
      expect(bankFirstRetryNoRec).toMatchObject({ kind: "conflict" });
      expect(await liveExpenseCents(ctx.db, bankFirst.id)).toEqual([2400]);

      // Settling that same linked observation with the undo recorder succeeds
      // and records a reversible itemization undo receipt.
      const [bankFirstRetryObs] = await getDb(ctx.db)
        .select()
        .from(sourceOrderObservation)
        .where(
          eq(
            sourceOrderObservation.id,
            bankFirstIngested.items[0]!.observationId,
          ),
        );
      const [bankFirstRetrySettled] = await settleOrderEvidence(
        ctx.db,
        [bankFirstRetryObs!],
        { actor: ctx.actor },
      );
      expect(bankFirstRetrySettled).toMatchObject({
        status: "settled",
        purchaseId: bankFirst.id,
        result: { kind: "enriched_bank_purchase" },
      });
      expect(await readItemizations(ctx.db, bankFirst.id)).toHaveLength(1);

      const bankFirst2 = await booked(w, "2026-10-12", {}, 26.0);
      await addAuditedBeneficiary(bankFirst2.id, w.party);
      const bankFirst2Ingested = await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        w.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: w.vendor.shortcode,
              source: { externalKey: "synthetic:bank-first-attr:2" },
              orderId: "SYNTH-BANK-FIRST-2",
              orderedAt: "2026-10-12",
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 26,
              lines: [
                {
                  title: "Synthetic Vise",
                  quantity: 1,
                  costType: "tools",
                  lineKind: "principal",
                  amount: 26,
                },
              ],
              payments: [],
            },
          ],
        }),
      );
      const [bankFirst2Obs] = await getDb(ctx.db)
        .select()
        .from(sourceOrderObservation)
        .where(
          eq(
            sourceOrderObservation.id,
            bankFirst2Ingested.items[0]!.observationId,
          ),
        );
      const [bankFirstSettled] = await settleOrderEvidence(
        ctx.db,
        [bankFirst2Obs!],
        { actor: ctx.actor },
      );
      expect(bankFirstSettled).toMatchObject({
        status: "settled",
        purchaseId: bankFirst2.id,
        result: { kind: "enriched_bank_purchase" },
      });
      expect(await readItemizations(ctx.db, bankFirst2.id)).toHaveLength(1);

      // A bank duplicate with creation-time beneficiaries (no update audit) must
      // NOT be retired onto an already-itemized order, because merge_bank_into_itemized
      // would drop its attribution.
      const settleMalletCapture = async (externalKey: string) => {
        const ingested = await ingestRetailerCapture(
          ctx.db,
          ctx.actor,
          w.party.id,
          ingestRetailerCaptureInput.parse({
            orders: [
              {
                vendorId: w.vendor.shortcode,
                source: { externalKey: externalKey },
                orderId: "SYNTH-RETIRE-ATTR-1",
                orderedAt: "2026-10-16",
                merchant: w.vendor.name,
                currency: "USD",
                printedGrandTotal: 33,
                lines: [
                  {
                    title: "Synthetic Mallet",
                    quantity: 1,
                    costType: "tools",
                    lineKind: "principal",
                    amount: 33,
                  },
                ],
                payments: [],
              },
            ],
          }),
        );
        const [obs] = await getDb(ctx.db)
          .select()
          .from(sourceOrderObservation)
          .where(
            eq(sourceOrderObservation.id, ingested.items[0]!.observationId),
          );
        const [settled] = await settleOrderEvidence(ctx.db, [obs!], {
          actor: ctx.actor,
        });
        return settled;
      };
      const dupInitialSettled = await settleMalletCapture(
        "synthetic:retire-attr:1",
      );
      expect(dupInitialSettled?.status).toBe("settled");

      const dupBank = await booked(w, "2026-10-16", {}, 33.0);
      const [dupBankExpense] = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, dupBank.id), notDeleted(expense)));
      await getDb(ctx.db).insert(expenseAttribution).values({
        expenseId: dupBankExpense!.id,
        role: "beneficiary",
        ledgerPartyId: w.party.id,
        weight: 1,
      });
      const dupReSettled = await settleMalletCapture("synthetic:retire-attr:2");
      // Because the bank duplicate has live attribution, it must not be retired
      // into the itemized order; the bank purchase stays live with its expense.
      expect(dupReSettled?.purchaseId).toBe(dupInitialSettled?.purchaseId);
      expect(await liveExpenseCents(ctx.db, dupBank.id)).toEqual([3300]);
      const q = getDb(ctx.db);
      const [liveBank] = await q
        .select({ id: purchase.id })
        .from(purchase)
        .where(and(eq(purchase.id, dupBank.id), notDeleted(purchase)));
      expect(liveBank?.id).toBe(dupBank.id);
      const [beneficiary] = await q
        .select({ weight: expenseAttribution.weight })
        .from(expenseAttribution)
        .where(
          and(
            eq(expenseAttribution.expenseId, dupBankExpense!.id),
            eq(expenseAttribution.ledgerPartyId, w.party.id),
            eq(expenseAttribution.role, "beneficiary"),
            notDeleted(expenseAttribution),
          ),
        );
      expect(beneficiary?.weight).toBe(1);
    });

    it.each<
      [
        string,
        (
          w: World,
          donor: { id: PurchaseId },
          orderKey: string,
        ) => Promise<void>,
      ]
    >([
      [
        "mailKeysChecksum is stale",
        async (w, donor, orderKey) => {
          await linkOrderKeyMail(w, donor, orderKey, "stale-chk", {
            staleMailKeysChecksum: true,
          });
        },
      ],
      [
        "a current event names a different order",
        async (w, donor, orderKey) => {
          await linkOrderKeyMail(w, donor, orderKey, "conflict-ev", {
            eventOrderId: "SYNTH-OTHER-99",
          });
        },
      ],
      [
        "another active linked email on the donor names a different order",
        async (w, donor, orderKey) => {
          await linkOrderKeyMail(w, donor, orderKey, "sibling-a");
          await linkOrderKeyMail(w, donor, "SYNTH-OTHER-99", "sibling-b");
        },
      ],
    ])(
      "ignores stale or contradictory mail corroboration when %s",
      async (_reason, setupMail) => {
        const w = await world();
        const donor = await booked(w, "2026-10-03", {}, 31.4);
        const orderKey = "SYNTH-STALE-1";
        await setupMail(w, donor, orderKey);
        const order = await w.order(orderKey);
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
        expect(await openQuestions()).toEqual([]);
        expect(await live()).toEqual([donor.id, order.id].toSorted());
      },
    );

    it("refuses to create a duplicate empty notice order when an unnumbered purchase already holds linked mail for that order key", async () => {
      const w = await world();
      const existingCharge = await booked(w, "2026-10-03", {}, 31.4);
      await linkOrderKeyMail(w, existingCharge, "SYNTH-GUARD-1", "guard");
      const run = await insertFieldsFixture(ctx.db, "run", {
        purpose: "mail_import",
        trigger: "manual",
        status: "running",
        coordinatorModel: "synthetic-model",
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "synthetic@example.test",
        ledgerPartyId: w.party.id,
        actorLedgerPartyShortcode: w.party.shortcode,
        input: null,
      });
      const created = await getDb(ctx.db).transaction((tx) =>
        bookUnconfirmedOrder(tx, {
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
          orderKey: "SYNTH-GUARD-1",
          day: "2026-10-02",
          actor: { ...ctx.actor, runId: run.id },
        }),
      );
      expect(created).toBeNull();
      expect(await live()).toEqual([existingCharge.id]);
    });

    it.each<
      [
        string,
        (
          w: World,
          lump: { id: PurchaseId },
          order: { id: PurchaseId },
        ) => Promise<unknown>,
      ]
    >([
      [
        "its mail says nothing was left to pay",
        (w, _lump, order) => linkMail(w, order, { nothingDue: true }),
      ],
      [
        "the charge is another member's",
        async (_w, lump) => {
          const { id } = await insertFieldsFixture(ctx.db, "ledgerParty", {
            name: "Synthetic other member",
            kind: "member",
          });
          await getDb(ctx.db)
            .update(purchase)
            .set({ purchaserOverrideId: id })
            .where(eq(purchase.id, lump.id));
        },
      ],
      [
        "its mail gives another total",
        (w, _lump, order) => read(w, order, { total: 6 }),
      ],
      [
        "the bank line names another order",
        (_w, lump) =>
          printOn(lump, { rawDescription: "SYNTHETIC ORDER #S900800700" }),
      ],
      [
        "the merchant names another order",
        (_w, lump) =>
          printOn(lump, { merchant: "SYNTHETIC ORDER #S900800700" }),
      ],
    ])("asks nothing when %s", async (_name, given) => {
      const w = await world();
      const lump = await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await given(w, lump, order);
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      expect(await live()).toEqual([lump.id, order.id].toSorted());
    });

    it.each([
      ["read in the mail", 0],
      ["copied from the order and withdrawn", 0],
      ["read in another store's mail", 1],
    ])(
      "a member refused a charge for a mail, number %s: %i questions",
      async (source, questions) => {
        const w = await world();
        const lump = await booked(w);
        const order = await w.order("SYNTH-OPEN-1");
        const inMail = source !== "copied from the order and withdrawn";
        const store = await insertFieldsFixture(ctx.db, "vendor", {
          name: "Synthetic other store",
        });
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: w.party.id,
          vendorId: questions ? store.id : w.vendor.id,
          messageId: "synthetic-refused",
          checksum: "b".repeat(64),
          ...(inMail && { orderKeys: ["SYNTH-OPEN-1"] }),
        });
        const [event] = await getDb(ctx.db)
          .insert(orderMailEvent)
          .values({
            orderMailId: mail.id,
            event: "shipped",
            orderId: inMail ? null : "SYNTH-OPEN-1",
            sourceKey: "synthetic-refused-event",
            payload: {},
          })
          .returning();
        const decide = (
          purchaseId: PurchaseId,
          choice: "linked" | "distinct",
          authority: "automatic" | "member",
        ) =>
          publishEmailLinkDecision(
            ctx.db,
            {
              eventId: event!.id,
              purchaseId,
              decision: choice,
              evidenceChecksum: mail.rawChecksum,
              decidedByUserId: ctx.actor.userId,
              proposedBy: authority === "member" ? "member" : "agent",
            },
            authority,
          );
        const [owner] = await getDb(ctx.db)
          .select({ id: email.id })
          .from(email)
          .where(eq(email.orderMailId, mail.id));
        const withdraw = async () => {
          await decide(order.id, "linked", "automatic");
          await retractAutomaticEmailLinks(ctx.db, {
            emailId: owner!.id,
            evidenceChecksum: mail.rawChecksum,
            decidedByUserId: ctx.actor.userId,
          });
        };
        await (inMail ? undefined : withdraw());
        await decide(lump.id, "distinct", "member");
        await read(w, order, { total: 4.2 });
        expect(await sweep()).toMatchObject({
          merged: 0,
          questionsOpened: questions,
        });
        expect(await live()).toEqual([lump.id, order.id].toSorted());
      },
    );

    it("gives everything back exactly as it was", async () => {
      const w = await world();
      const [shed, fence] = await Promise.all(
        ["Synthetic shed", "Synthetic fence"].map((name) =>
          insertFieldsFixture(ctx.db, "project", { name }),
        ),
      );
      const [trip, fair] = await Promise.all(
        ["Synthetic trip", "Synthetic fair"].map((name) =>
          insertFieldsFixture(ctx.db, "outing", {
            name,
            kind: "festival",
            startDate: "2026-10-02",
          }),
        ),
      );
      const lump = await booked(w, "2026-10-02", {
        defaultProjectId: shed!.id,
        defaultOutingId: trip!.id,
        notes: "Synthetic note",
      });
      await changeExpenses(lump.id, { name: "Synthetic present" });
      const image = await createImageFixture(ctx.db, "synthetic-document");
      await insertEntityAttachments(ctx.db, {
        entityId: lump.id,
        imageId: image.id,
        role: "attachment",
        documentKind: "other",
      });
      const [line] = await getDb(ctx.db).select().from(expense);
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", line!.shortcode),
        {
          beneficiaries: [
            {
              partyId: parseShortcodeFor("ledgerParty", w.party.shortcode),
              weight: 1,
            },
          ],
        },
        ctx.actor,
      );
      const order = await w.order("SYNTH-OPEN-1", {
        defaultProjectId: fence!.id,
        defaultOutingId: fair!.id,
      });
      await read(w, order, { total: 4.2 });
      const before = await books();
      await sweep();
      await press();
      expect(
        await getDb(ctx.db)
          .select({
            purchaseId: expense.purchaseId,
            name: expense.name,
            projectId: expense.projectId,
            outingId: effectiveExpenseOutingSql(),
          })
          .from(expense),
      ).toEqual([
        {
          purchaseId: order.id,
          name: "Synthetic present",
          projectId: shed!.id,
          outingId: trip!.id,
        },
      ]);
      expect((await undoJoin(order)).isError).toBeFalsy();
      expect(await books()).toEqual(before);
    });

    const file = async (
      image: { id: Awaited<ReturnType<typeof createImageFixture>>["id"] },
      entityId: PurchaseId,
      documentKind: "invoice" | "other",
    ) =>
      insertEntityAttachments(ctx.db, {
        entityId,
        imageId: image.id,
        role: "attachment",
        documentKind,
      });
    const refund = async (w: World, lump: { id: PurchaseId }) => {
      const [line] = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(eq(expense.purchaseId, lump.id));
      await createPurchaseEventRecords(ctx.db, "expense", [
        {
          purchaseId: (await w.order(null, { date: "2026-08-01" })).id,
          name: "Synthetic refund",
          cost: -100n,
          date: "2026-10-05",
          lineKind: "principal",
          economicRole: "vendor",
          costType: "materials",
          trade: "other",
          offsetsExpenseId: line!.id,
        },
      ]);
    };

    it.each<
      [
        string,
        (w: World, lump: { id: PurchaseId }) => Promise<unknown>,
        () => Promise<Partial<typeof purchase.$inferInsert>>,
      ]
    >([
      ["a refund offsets its line", refund, async () => ({})],
      [
        "only the order has an outing",
        async () => {},
        async () => ({
          defaultOutingId: (
            await insertFieldsFixture(ctx.db, "outing", {
              name: "Synthetic fair",
              kind: "festival",
              startDate: "2026-10-02",
            })
          ).id,
        }),
      ],
      [
        "only the order has a project",
        async () => {},
        async () => ({
          defaultProjectId: (
            await insertFieldsFixture(ctx.db, "project", {
              name: "Synthetic fence",
            })
          ).id,
        }),
      ],
    ])("offers no charge when %s", async (_name, given, own) => {
      const w = await world();
      const lump = await booked(w);
      await w.order("SYNTH-OPEN-1", await own());
      await given(w, lump);
      const before = await books();
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      expect(await openQuestions()).toEqual([]);
      expect(await books()).toEqual(before);
    });

    it("takes a charge off an open card once it cannot join", async () => {
      const w = await world();
      const lump = await booked(w);
      const other = await booked(w, "2026-10-03", {}, 9);
      await printOn(other, { merchant: "SYNTHETIC ORDER #SYNTH-OPEN-1" });
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      await sweep();
      expect(labels((await openQuestions())[0])).toHaveLength(3);
      await refund(w, lump);
      // Not rehearsed again at once: a press on it is refused meanwhile.
      expect(await sweep()).toMatchObject({ questionsOpened: 0 });
      expect(labels((await openQuestions())[0])).toHaveLength(3);
      await aWeekPasses();
      await sweep();
      expect(labels((await openQuestions())[0])).toEqual([
        "Paid by $9.00 on 2026-10-03 (mail says $4.20)",
        "None of these",
      ]);
      await refund(w, other);
      await aWeekPasses();
      await sweep();
      expect(await openQuestions()).toEqual([]);
    });

    it("asks about every order over many small pages, past one that throws", async () => {
      const w = await world();
      const orders: { id: PurchaseId }[] = [];
      for (let n = 0; n < 23; n += 1) {
        const date = shiftPlainDate("2024-01-01", n * 40);
        await booked(w, date, {}, 5 + n);
        const order = await w.order(`SYNTH-MANY-${n}`, { date });
        await read(w, order, { total: 5 + n });
        orders.push(order);
      }
      const broken = orders.map(({ id }) => id).toSorted()[2]!;
      // The rehearsed identity decision sorts the order and donor UUIDs.
      await getDb(ctx.db).execute(
        sql.raw(`ALTER TABLE "Decision" ADD CONSTRAINT synthetic_failure
          CHECK (subject <> 'purchase:${broken}' AND other <> 'purchase:${broken}') NOT VALID`),
      );
      let cursor: Parameters<typeof discoverPurchases>[1] = {
        phase: "finance_duplicates",
      };
      const perPage: number[] = [];
      try {
        while (cursor && perPage.length < 20) {
          const before = (await openQuestions()).length;
          ({ cursor } = await discoverPurchases(ctx.db, cursor, {
            deadline: new Date(Date.now() + 25_000),
            signal: new AbortController().signal,
            fence: async () => {},
            renew: async () => true,
            fenced: async (work) => work(ctx.db),
          }));
          perPage.push((await openQuestions()).length - before);
        }
      } finally {
        await getDb(ctx.db).execute(
          sql`ALTER TABLE "Decision" DROP CONSTRAINT synthetic_failure`,
        );
      }
      // A cursor that ends has been through every later phase.
      expect(cursor).toBeNull();
      expect(Math.max(...perPage)).toBeLessThanOrEqual(6);
      expect(
        (await openQuestions()).map((row) => row.primaryEntityId).toSorted(),
      ).toEqual(
        orders
          .map(({ id }) => id)
          .filter((id) => id !== broken)
          .toSorted(),
      );
    });

    it("offers a shared document's charge only while both agree on its kind", async () => {
      const w = await world();
      const lump = await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      const image = await createImageFixture(ctx.db, "synthetic-document");
      await file(image, lump.id, "invoice");
      await file(image, order.id, "other");
      expect(await sweep()).toMatchObject({ questionsOpened: 0 });
      await reclassifyPurchaseDocument(
        ctx.db,
        {
          purchaseId: order.shortcode,
          imageId: image.shortcode,
          documentKind: "invoice",
        },
        ctx.actor,
      );
      const before = await books();
      expect(await sweep()).toMatchObject({ questionsOpened: 1 });
      await press();
      expect((await undoJoin(order)).isError).toBeFalsy();
      expect(await books()).toEqual(before);
    });

    it("shows the bank's date on the button", async () => {
      const w = await world();
      const lump = await booked(w);
      await getDb(ctx.db)
        .update(purchase)
        .set({ date: "2026-10-04" })
        .where(eq(purchase.id, lump.id));
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      await sweep();
      expect(labels((await openQuestions())[0])).toEqual([
        "Paid by $4.20 on 2026-10-02, the total in its mail",
        "None of these",
      ]);
    });

    it("closes another charge's card that offers the order", async () => {
      const w = await world();
      await getDb(ctx.db)
        .update(financialAccount)
        .set({ ledgerPartyId: null })
        .where(eq(financialAccount.id, w.card.id));
      await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      const waiting = await w.charge();
      await w.reconcile(waiting);
      await sweep();
      const cards = await openQuestions();
      expect(
        cards.map(({ primaryEntity }) => primaryEntity).toSorted(),
      ).toEqual(["financialTransaction", "purchase"]);
      await answer(
        cards.find(({ primaryEntity }) => primaryEntity === "purchase")!,
        "merge_same",
      );
      expect(await openQuestions()).toEqual([]);
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([420]);
    });

    it("closes the question once a charge is booked onto the order", async () => {
      const w = await world();
      await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      await sweep();
      expect(await openQuestions()).toHaveLength(1);
      await bookFinancialTransaction(
        ctx.db,
        financialBookingInput.parse({
          transactionId: (await w.charge()).shortcode,
          purchaseId: order.shortcode,
        }),
        ctx.actor,
      );
      expect(await openQuestions()).toEqual([]);
    });

    it("lets one charge pay only one of two orders", async () => {
      const w = await world();
      await booked(w);
      const order1 = await w.order("SYNTH-OPEN-1");
      const order2 = await w.order("SYNTH-OPEN-2");
      await read(w, order1, { total: 4.2 });
      await read(w, order2, { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 2 });
      const [first, second] = await openQuestions();
      await answer(first!, "merge_same");
      await expect(answer(second!, "merge_same")).rejects.toThrow(
        "duplicate-settlement candidates",
      );
      const costs = await getDb(ctx.db)
        .select({ cost: expense.cost })
        .from(expense)
        .where(isNull(expense.deletedAt));
      expect(costs).toEqual([{ cost: 420n }]);
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      expect(await openQuestions()).toEqual([]);
    });

    it.each<
      [
        string,
        (
          w: World,
          order: { shortcode: PurchaseShortcode },
          image: Awaited<ReturnType<typeof createImageFixture>>,
        ) => Promise<unknown>,
      ]
    >([
      [
        "whether the charge confirms its merchant",
        async (_w, order) => {
          const [paid] = await getDb(ctx.db)
            .select({
              code: financialTransaction.shortcode,
              confirms: financialTransactionAllocation.confirmsMerchant,
            })
            .from(financialTransactionAllocation)
            .innerJoin(
              financialTransaction,
              eq(
                financialTransaction.id,
                financialTransactionAllocation.transactionId,
              ),
            );
          await applyFinancialSettlementAllocation(
            ctx.db,
            financialSettlementAllocationInput.parse({
              transactionId: paid!.code,
              priorAllocations: [
                {
                  purchaseId: order.shortcode,
                  amount: 4.2,
                  confirmsMerchant: paid!.confirms,
                },
              ],
              allocations: [
                {
                  purchaseId: order.shortcode,
                  amount: 4.2,
                  confirmsMerchant: !paid!.confirms,
                },
              ],
            }),
            ctx.actor,
          );
        },
      ],
      [
        "a document that came along",
        (_w, order, image) =>
          reclassifyPurchaseDocument(
            ctx.db,
            {
              purchaseId: order.shortcode,
              imageId: image.shortcode,
              documentKind: "invoice",
            },
            ctx.actor,
          ),
      ],
      [
        "the order",
        (_w, order) =>
          updatePurchase(
            ctx.db,
            order.shortcode,
            { displayLabel: "Synthetic label" },
            ctx.actor,
          ),
      ],
      [
        "who the line is for",
        async (w) => {
          const [line] = await getDb(ctx.db).select().from(expense);
          await updateExpense(
            ctx.db,
            parseShortcodeFor("expense", line!.shortcode),
            {
              beneficiaries: [
                {
                  partyId: parseShortcodeFor("ledgerParty", w.party.shortcode),
                  weight: 1,
                },
              ],
            },
            ctx.actor,
          );
        },
      ],
    ])("refuses Undo once somebody changed %s", async (_name, change) => {
      const w = await world();
      const lump = await booked(w);
      const image = await createImageFixture(ctx.db, "synthetic-document");
      await insertEntityAttachments(ctx.db, {
        entityId: lump.id,
        imageId: image.id,
        role: "attachment",
        documentKind: "other",
      });
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      await sweep();
      await press();
      const fold = await readFold(order.shortcode);
      const { expectedState } = await preview(fold);
      await change(w, order, image);
      const after = await books();
      expect((await undo(fold, expectedState)).isError).toBe(true);
      expect(await books()).toEqual(after);
    });

    it("refuses only the charges it shows, and tells equal ones apart", async () => {
      const w = await world();
      const lumps = [];
      for (const _n of [1, 2, 3, 4, 5, 6, 7, 8, 9])
        lumps.push(await booked(w, "2026-10-02", {}, 40));
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 40 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
      expect(card!.metadata?.unrankedActions).toBe(true);
      const labels = card!.actions.map(({ label }) => label);
      expect(labels).toHaveLength(9);
      expect(new Set(labels).size).toBe(9);
      const refusable = ({ actions }: { actions: { payload: object }[] }) =>
        z
          .object({ candidateIds: z.array(z.string()) })
          .parse(actions.at(-1)!.payload).candidateIds;
      const offered = card!.actions
        .filter(({ kind }) => kind === "merge_same")
        .map(
          ({ payload }) =>
            z.object({ secondaryId: z.string() }).parse(payload).secondaryId,
        );
      expect(new Set(refusable(card!))).toEqual(new Set(offered));
      await answer(card!, "keep_distinct");
      await sweep();
      const [next] = await openQuestions();
      expect(refusable(next!)).toEqual(
        lumps.map(({ id }) => id).filter((id) => !offered.includes(id)),
      );
    });
  });

  it("imports nothing from a mail that prints another currency", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const paid = await w.charge();
    await w.reconcile(paid);
    await expect(printLater(w, 42, true, "EUR")).rejects.toThrow(
      "ask the member",
    );
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([4200]);
  });

  it("holds a joined pending charge that posts for another amount", async () => {
    const w = await world();
    await getDb(ctx.db)
      .update(financialAccount)
      .set({
        sourceAliases: [
          {
            source: "monarch",
            alias: "Synthetic card",
            externalAccountId: "synthetic-account",
          },
        ],
      })
      .where(eq(financialAccount.id, w.card.id));
    const statement = async (
      providerStatus: "pending" | "posted",
      providerAmount: number,
    ) => {
      const rows = {
        import: {
          source: "monarch",
          label: `${providerStatus}.json`,
          fingerprint: `synthetic-${providerStatus}`,
          dateKind: "posted",
          rowCountDeclared: 1,
          observedAt:
            providerStatus === "pending"
              ? "2026-10-02T10:00:00.000Z"
              : "2026-10-04T10:00:00.000Z",
          notes: null,
        },
        rows: [
          {
            rowPosition: 1,
            providerTransactionId: "synthetic-charge",
            providerAccountId: "synthetic-account",
            accountDescriptor: "Synthetic card",
            statementDate: "2026-10-02",
            providerAmount,
            merchant: w.vendor.name,
            rawDescription: w.vendor.name,
            sourceCategory: "Shopping",
            providerStatus,
            providerNotes: null,
            providerData: {
              transaction: {
                id: "synthetic-charge",
                account_id: "synthetic-account",
              },
              account: { id: "synthetic-account" },
            },
          },
        ],
      };
      await recordSourceTransactionRecords(
        ctx.db,
        recordSourceTransactionRecordsInput.parse(rows),
        ctx.actor,
      );
      const [row] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.providerStatus, providerStatus));
      return row!;
    };
    const order = await w.order("SYNTH-OPEN-1");
    const paid = await w.charge({ status: "pending", postedDate: null });
    const attach = (observationId: string, fields: string[]) =>
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId,
          accountId: w.card.shortcode,
          application: {
            action: "attach",
            transactionId: paid.shortcode,
            fields,
          },
        }),
      );
    await attach((await statement("pending", -42)).shortcode, []);
    const joined = {
      held: [{ purchaseId: order.id, cents: 4200n }],
      purchases: 1,
    };
    await w.reconcile(paid);
    expect(await w.books(paid)).toEqual(joined);

    const posted = await statement("posted", -48);
    expect(
      await reconcileBankTransaction(ctx.db, posted.id, { actor: ctx.actor }),
    ).toMatchObject({ kind: "skipped", reason: "not_current" });
    // The statement row itself waits for the member.
    expect(
      (await listSourceTransactionRecords(ctx.db, {})).data.map(
        ({ reviewState }) => reviewState,
      ),
    ).toEqual(["revision_order_unknown", "revision_order_unknown"]);
    await expect(
      attach(posted.shortcode, ["amount", "status"]),
    ).rejects.toThrow("revision_order_unknown");
    expect(await w.books(paid)).toEqual(joined);
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([4200]);
    const undone = await previewAndUndo(await readFold(order.shortcode));
    expect(undone.isError).toBeFalsy();
    expect(await w.books(paid)).toMatchObject({
      held: [{ cents: 4200n }],
      purchases: 2,
    });
  });

  describe("a ride whose hold says so in its descriptor", () => {
    async function rides() {
      const w = await world();
      await getDb(ctx.db)
        .update(financialAccount)
        .set({
          sourceAliases: (["monarch", "copilot"] as const).map((source) => ({
            source,
            alias: "Synthetic card",
            externalAccountId: "synthetic-account",
          })),
        })
        .where(eq(financialAccount.id, w.card.id));
      const record = async (row: {
        id: string;
        kind: "hold" | "settled";
        dollars: number;
        day: number;
        status?: "pending" | "posted" | null;
        source?: "monarch" | "copilot";
        description?: string;
        card?: string;
      }) => {
        await recordSourceTransactionRecords(
          ctx.db,
          recordSourceTransactionRecordsInput.parse({
            import: {
              source: row.source ?? "monarch",
              label: "synthetic-rides.json",
              fingerprint: JSON.stringify(row),
              dateKind: "posted",
              rowCountDeclared: 1,
              observedAt: `2026-10-0${row.day}T10:00:00.000Z`,
              notes: null,
            },
            rows: [
              {
                rowPosition: 1,
                providerTransactionId: row.id,
                providerAccountId: "synthetic-account",
                accountDescriptor: row.card ?? "Synthetic card",
                statementDate: "2026-10-02",
                providerAmount: -row.dollars,
                merchant: row.description ?? w.vendor.name,
                rawDescription:
                  row.description ??
                  (row.kind === "hold"
                    ? "UBER * PENDING SYNTHETIC CITY"
                    : "UBER *TRIP SYNTHETIC CITY"),
                sourceCategory: "Taxi & Ride Shares",
                providerStatus:
                  row.status === undefined ? "posted" : row.status,
                providerNotes: null,
                providerData: {
                  transaction: {
                    id: row.id,
                    account_id: "synthetic-account",
                  },
                  account: { id: "synthetic-account" },
                },
              },
            ],
          }),
          ctx.actor,
        );
      };
      const occurrence = async (id: string) => {
        const [row] = await getDb(ctx.db)
          .select()
          .from(sourceTransactionRecord)
          .where(
            and(
              eq(sourceTransactionRecord.providerIdentity, id),
              eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
            ),
          );
        return row!;
      };
      const charge = async (id: string) => {
        const [row] = await getDb(ctx.db)
          .select()
          .from(financialTransaction)
          .where(
            eq(
              financialTransaction.id,
              (await occurrence(id)).acceptedTransactionId!,
            ),
          );
        return row!;
      };
      const decide = async (id: string) =>
        decideStatement(
          ctx.db,
          ctx.actor,
          statementDecisionInput.parse({
            observationId: (await occurrence(id)).shortcode,
            accountId: w.card.shortcode,
            application: { action: "create", kindOverride: "purchase" },
          }),
        );
      const live = async () =>
        (
          await getDb(ctx.db)
            .select({ id: financialTransaction.id })
            .from(financialTransaction)
            .where(isNull(financialTransaction.deletedAt))
        ).length;
      const drain = () =>
        acceptStatementHistory(ctx.db, ctx.actor, {
          accountId: w.card.shortcode,
        });
      return { ...w, record, occurrence, charge, decide, live, drain };
    }

    const booksOnce = async (
      w: Awaited<ReturnType<typeof rides>>,
      id: string,
      dollars: number,
    ) => {
      const settled = await w.charge(id);
      expect(settled.amount).toBe(BigInt(dollars * 100));
      expect(await w.books(settled)).toMatchObject({
        held: [{ cents: BigInt(dollars * 100) }],
        purchases: 1,
      });
      expect(await w.live()).toBe(1);
    };

    it.each([null, "pending", "posted"] as const)(
      "never books a hold exported as %s, even when asked to",
      async (status) => {
        const w = await rides();
        await w.record({
          id: "ride",
          kind: "hold",
          dollars: 40,
          day: 2,
          status,
        });
        expect(await w.drain()).toMatchObject({ accepted: 0 });
        await expect(w.decide("ride")).rejects.toThrow(/authorization hold/);
        expect(
          await getDb(ctx.db)
            .select({ id: decision.id })
            .from(decision)
            .where(
              eq(decision.subject, `bank:${(await w.occurrence("ride")).id}`),
            ),
        ).toEqual([]);
        expect(await w.occurrence("ride")).toMatchObject({
          acceptedTransactionId: null,
          disposition: "open",
          reviewState: "ready",
        });
        expect(await w.live()).toBe(0);
      },
    );

    it.each(
      (["ride", "hold"] as const).flatMap((id) =>
        ([null, "pending", "posted"] as const).flatMap((status) =>
          ([null, "posted"] as const).flatMap((settledAs) =>
            [40, 48].map((dollars) => ({ id, status, settledAs, dollars })),
          ),
        ),
      ),
    )(
      "books once: a $status hold with id $id, settled as $settledAs at $dollars",
      async ({ id, status, settledAs, dollars }) => {
        const w = await rides();
        const hold = { id, kind: "hold", dollars: 40, status } as const;
        await w.record({ ...hold, day: 3 });
        await w.drain();
        // An older snapshot of the hold, then a newer one at another price.
        await w.record({ ...hold, dollars: 41, day: 2 });
        await w.record({ ...hold, dollars: 43, day: 4 });
        await w.record({
          id: "ride",
          kind: "settled",
          dollars,
          day: 5,
          status: settledAs,
        });
        expect(await w.drain()).toMatchObject({ accepted: 1 });
        await booksOnce(w, "ride", dollars);

        // A replayed hold neither reopens nor changes the ride.
        await w.record({ ...hold, dollars: 42, day: 2 });
        expect((await w.occurrence("ride")).reviewState).toBe("ready");
        expect(await w.drain()).toMatchObject({ accepted: 0 });
        await booksOnce(w, "ride", dollars);
      },
    );

    it("books once when another source reports the settled ride first", async () => {
      const w = await rides();
      await w.record({ id: "ride", kind: "hold", dollars: 40, day: 2 });
      const settled = { kind: "settled", dollars: 48 } as const;
      await w.record({ ...settled, id: "other", day: 5, source: "copilot" });
      expect(await w.drain()).toMatchObject({ accepted: 1 });
      await w.record({ ...settled, id: "ride", day: 6 });
      await w.drain();
      await booksOnce(w, "ride", 48);
    });

    it("does not let a leftover hold hide a copy from another source", async () => {
      const w = await rides();
      await w.record({ id: "hold", kind: "hold", dollars: 40, day: 2 });
      const settled = { kind: "settled", dollars: 40 } as const;
      await w.record({
        ...settled,
        id: "other",
        day: 5,
        source: "copilot",
        description: "Uber Trip",
      });
      expect(await w.drain()).toMatchObject({ accepted: 1 });
      await w.record({ ...settled, id: "ride", day: 6, description: "Uber" });
      expect(await w.drain()).toMatchObject({ attached: 1 });
      expect((await w.charge("ride")).amount).toBe(4000n);
      expect(await w.live()).toBe(1);
    });

    it("ignores an older hold under the account's former label", async () => {
      const w = await rides();
      const hold = { id: "ride", kind: "hold", dollars: 40 } as const;
      await w.record({ ...hold, day: 3 });
      await w.record({ ...hold, day: 2, card: "Former label" });
      expect((await w.occurrence("ride")).reviewState).toBe("ready");
      await w.record({ id: "ride", kind: "settled", dollars: 48, day: 5 });
      expect(await w.drain()).toMatchObject({ accepted: 1 });
      await booksOnce(w, "ride", 48);
    });

    it.each([null, "pending", "posted"] as const)(
      "records that a %s hold was seen again",
      async (status) => {
        const w = await rides();
        const hold = { id: "ride", kind: "hold", dollars: 40, status } as const;
        await w.record({ ...hold, day: 2 });
        const { currentObservationId } = await w.occurrence("ride");
        await w.record({ ...hold, day: 4 });
        expect(await w.occurrence("ride")).toMatchObject({
          currentObservationId,
          reviewState: "ready",
          lastObservedAt: new Date("2026-10-04T10:00:00.000Z"),
        });
      },
    );

    it("keeps a zero-dollar hold open for the charge that settles it", async () => {
      const w = await rides();
      await w.record({ id: "ride", kind: "hold", dollars: 0, day: 2 });
      expect(
        await reconcileBankTransaction(
          ctx.db,
          (await w.occurrence("ride")).currentObservationId!,
        ),
      ).toEqual({ kind: "skipped", reason: "authorization_hold" });
      await w.record({ id: "ride", kind: "settled", dollars: 40, day: 5 });
      expect(await w.drain()).toMatchObject({ accepted: 1 });
      await booksOnce(w, "ride", 40);
    });

    it("asks for review when a hold booked before this rule settles higher", async () => {
      const w = await rides();
      await w.record({ id: "ride", kind: "hold", dollars: 40, day: 2 });
      const booked = await seedBankTransaction(ctx.db, {
        accountId: w.card.id,
        amount: 4000n,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-10-02",
        rawDescription: "UBER * PENDING SYNTHETIC CITY",
      });
      await getDb(ctx.db)
        .update(sourceTransactionRecord)
        .set({ acceptedTransactionId: booked.id })
        .where(eq(sourceTransactionRecord.id, (await w.occurrence("ride")).id));
      const before = await w.charge("ride");
      await w.record({ id: "ride", kind: "settled", dollars: 48, day: 5 });
      expect((await w.occurrence("ride")).reviewState).toBe(
        "revision_order_unknown",
      );
      expect(await w.drain()).toMatchObject({ accepted: 0 });
      expect(await w.charge("ride")).toEqual(before);
    });
  });

  describe("refusedPurchases", () => {
    const seedRefusedMail = async (
      w: World,
      opts: {
        messageId: string;
        checksum: string;
        vendorId?: VendorId | null;
        orderKeys?: string[];
        rawOrderKeysSql?: ReturnType<typeof sql>;
        eventOrderId?: string | null;
        deleted?: boolean;
        refusedPurchaseIds: readonly PurchaseId[];
        linkedPurchaseIds?: readonly PurchaseId[];
        automaticRefusedPurchaseIds?: readonly PurchaseId[];
      },
    ) => {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: w.party.id,
        vendorId: opts.vendorId === undefined ? w.vendor.id : opts.vendorId,
        messageId: opts.messageId,
        checksum: opts.checksum,
        ...(opts.orderKeys !== undefined && { orderKeys: opts.orderKeys }),
      });
      const [owner] = await getDb(ctx.db)
        .select({ id: email.id })
        .from(email)
        .where(eq(email.orderMailId, mail.id));
      if (opts.rawOrderKeysSql) {
        await getDb(ctx.db).execute(
          sql`UPDATE "Email" SET "orderKeys" = ${opts.rawOrderKeysSql} WHERE id = ${owner!.id}`,
        );
      }
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: mail.id,
          event: "shipped",
          orderId: opts.eventOrderId ?? null,
          sourceKey: `${opts.messageId}-event`,
          payload: {},
        })
        .returning();
      const decide = (
        purchaseId: PurchaseId,
        choice: EmailPurchaseDecisionValue,
        authority: "automatic" | "member",
      ) =>
        publishEmailLinkDecision(
          ctx.db,
          {
            eventId: event!.id,
            purchaseId,
            decision: choice,
            evidenceChecksum: mail.rawChecksum,
            decidedByUserId: ctx.actor.userId,
            proposedBy: authority === "member" ? "member" : "agent",
          },
          authority,
        );
      for (const id of opts.automaticRefusedPurchaseIds ?? [])
        await decide(id, "distinct", "automatic");
      for (const id of opts.refusedPurchaseIds)
        await decide(id, "distinct", "member");
      for (const id of opts.linkedPurchaseIds ?? [])
        await decide(id, "linked", "member");
      if (opts.deleted) {
        await getDb(ctx.db)
          .update(email)
          .set({ deletedAt: new Date("2026-10-05T00:00:00Z") })
          .where(eq(email.id, owner!.id));
      }
    };

    it("returns refused purchases across mail-numbered, event-numbered, deleted, null/non-array orderKeys, vendor scoping, and multiple purchases", async () => {
      const w = await world();
      const otherVendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic rival vendor",
      });

      const orderMailNum = await w.order("Order #synth-mail-1");
      const orderEventNum = await w.order("SYNTH-EVENT-2");
      const orderBoth = await w.order("SYNTH-BOTH-3");
      const orderDeleted = await w.order("SYNTH-DEL-4");
      const orderNonArray = await w.order("SYNTH-NONARR-5");
      const orderOtherVendor = await w.order("SYNTH-OTHER-6");
      const orderNullId = await w.order(null);

      const refusedA = await w.order(null, { statedTotal: 1100n });
      const linkedA = await w.order(null, { statedTotal: 1200n });
      const autoRefusedA = await w.order(null, { statedTotal: 1300n });
      const refusedB = await w.order(null, { statedTotal: 1500n });
      const refusedC1 = await w.order(null, { statedTotal: 1600n });
      const refusedC2 = await w.order(null, { statedTotal: 1700n });
      const refusedDeleted = await w.order(null, { statedTotal: 1800n });
      const refusedNonArray = await w.order(null, { statedTotal: 1900n });
      const refusedNonArrayEvent = await w.order(null, { statedTotal: 2000n });
      const refusedOtherVendor = await w.order(null, { statedTotal: 2100n });

      // 1. Mail-numbered via orderKeys array (plus linked and automatic ignored)
      await seedRefusedMail(w, {
        messageId: "synth-mail-num",
        checksum: "a".repeat(64),
        orderKeys: ["SYNTH-MAIL-1", "SYNTH-UNRELATED"],
        eventOrderId: null,
        refusedPurchaseIds: [refusedA.id],
        linkedPurchaseIds: [linkedA.id],
        automaticRefusedPurchaseIds: [autoRefusedA.id],
      });

      // 2. Event-numbered (with normalization on event.orderId), empty orderKeys
      await seedRefusedMail(w, {
        messageId: "synth-event-num",
        checksum: "b".repeat(64),
        orderKeys: [],
        eventOrderId: "Order #synth-event-2",
        refusedPurchaseIds: [refusedB.id],
      });

      // 3. Both mail-numbered and event-numbered (deduped), plus a second null-vendor mail
      await seedRefusedMail(w, {
        messageId: "synth-both-1",
        checksum: "c".repeat(64),
        orderKeys: ["SYNTH-BOTH-3"],
        eventOrderId: "SYNTH-BOTH-3",
        refusedPurchaseIds: [refusedC1.id],
      });
      await seedRefusedMail(w, {
        messageId: "synth-both-null-vendor",
        checksum: "d".repeat(64),
        vendorId: null,
        orderKeys: ["SYNTH-BOTH-3"],
        eventOrderId: null,
        refusedPurchaseIds: [refusedC2.id],
      });

      // 4. Deleted mail matching both orderKeys and event must be excluded
      await seedRefusedMail(w, {
        messageId: "synth-deleted",
        checksum: "e".repeat(64),
        orderKeys: ["SYNTH-DEL-4"],
        eventOrderId: "SYNTH-DEL-4",
        deleted: true,
        refusedPurchaseIds: [refusedDeleted.id],
      });

      // 5. SQL NULL and non-array jsonb orderKeys must not match or error; event branch still works
      const nonArrayPayloads = [
        ["null-sql", sql`NULL`],
        ["null-json", sql`'null'::jsonb`],
        ["object-json", sql`'{"SYNTH-NONARR-5": true}'::jsonb`],
        ["string-json", sql`'"SYNTH-NONARR-5"'::jsonb`],
        ["number-json", sql`'123'::jsonb`],
      ] as const;
      for (const [
        index,
        [label, rawOrderKeysSql],
      ] of nonArrayPayloads.entries()) {
        await seedRefusedMail(w, {
          messageId: `synth-nonarr-${label}`,
          checksum: String(index + 1).repeat(64),
          rawOrderKeysSql,
          eventOrderId: null,
          refusedPurchaseIds: [refusedNonArray.id],
        });
      }
      await seedRefusedMail(w, {
        messageId: "synth-nonarr-with-event",
        checksum: "9".repeat(64),
        rawOrderKeysSql: sql`'{}'::jsonb`,
        eventOrderId: "SYNTH-NONARR-5",
        refusedPurchaseIds: [refusedNonArrayEvent.id],
      });

      // 6. Another vendor's mail must not match
      await seedRefusedMail(w, {
        messageId: "synth-other-vendor",
        checksum: "f".repeat(64),
        vendorId: otherVendor.id,
        orderKeys: ["SYNTH-OTHER-6"],
        eventOrderId: "SYNTH-OTHER-6",
        refusedPurchaseIds: [refusedOtherVendor.id],
      });

      expect(await refusedPurchases(ctx.db, [])).toEqual(new Map());

      const actual = await refusedPurchases(ctx.db, [
        orderMailNum.id,
        orderEventNum.id,
        orderBoth.id,
        orderDeleted.id,
        orderNonArray.id,
        orderOtherVendor.id,
        orderNullId.id,
      ]);

      expect(actual).toEqual(
        new Map([
          [orderMailNum.id, new Set([refusedA.id])],
          [orderEventNum.id, new Set([refusedB.id])],
          [orderBoth.id, new Set([refusedC1.id, refusedC2.id])],
          [orderNonArray.id, new Set([refusedNonArrayEvent.id])],
        ]),
      );
    });

    it("probes Email_live_orderKeys_gin_idx from wanted keys with far fewer buffers than full Email expansion", async () => {
      const w = await world();
      const targetOrder = await w.order("SYNTH-GIN-TARGET-1");
      const refusedTarget = await w.order(null, { statedTotal: 2500n });
      await seedRefusedMail(w, {
        messageId: "synth-gin-target",
        checksum: "a".repeat(64),
        orderKeys: ["SYNTH-GIN-TARGET-1"],
        eventOrderId: null,
        refusedPurchaseIds: [refusedTarget.id],
      });

      // Populate live, deleted, and non-array Email rows so Postgres plans realistically.
      await getDb(ctx.db).execute(sql`
        WITH series AS (
          SELECT g, gen_random_uuid() AS id,
            'EML-SYN' || lpad(g::text, 5, '0') AS shortcode
          FROM generate_series(1, 2000) g
        ),
        ins_entity AS (
          INSERT INTO "Entity" (id, kind, shortcode)
          SELECT id, ${entitySchema.enum.email}, shortcode FROM series
        )
        INSERT INTO "Email" (
          id, shortcode, "ledgerPartyId", "mailboxId", "messageId",
          sender, subject, checksum, status, "orderKeys", "deletedAt"
        )
        SELECT
          id,
          shortcode,
          ${w.party.id}::uuid,
          'synthetic-mailbox',
          'synth-noise-' || g,
          'orders@shop.example',
          'Order ' || g,
          md5('synth-noise-' || g) || md5('pad-' || g),
          ${"completed"},
          CASE
            WHEN g % 20 = 0 THEN '{}'::jsonb
            WHEN g % 20 = 1 THEN NULL
            ELSE jsonb_build_array('SYNTH-NOISE-' || g, 'SYNTH-EXTRA-' || g)
          END,
          CASE WHEN g % 15 = 0 THEN now() ELSE NULL END
        FROM series
      `);
      await getDb(ctx.db).execute(
        sql`ANALYZE "Email", "Purchase", "OrderMailEvent", "OrderMail"`,
      );

      const orderIds = [targetOrder.id];
      const newQuery = refusedPurchasesSql(orderIds);

      const legacyQuery = sql`
        WITH wanted AS MATERIALIZED (
          SELECT id, "vendorId", ${normalizedOrderIdSql(sql`"orderId"`)} AS key
          FROM "Purchase" WHERE id = ANY(${uuidArrayParam(orderIds)})
        ), numbered AS (
          SELECT mail.id, printed.key FROM "Email" mail
          CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(mail."orderKeys") = 'array' THEN mail."orderKeys" ELSE '[]' END) printed(key)
          UNION
          SELECT mail.id, ${normalizedOrderIdSql(sql`event."orderId"`)} FROM "OrderMailEvent" event
          JOIN "Email" mail ON mail."orderMailId" = event."orderMailId"
        ), mails AS MATERIALIZED (
          SELECT wanted.id AS "order", mail.id, mail.checksum
          FROM wanted JOIN numbered USING (key)
          JOIN "Email" mail ON mail.id = numbered.id AND ${notDeleted("mail")}
          LEFT JOIN "OrderMail" original ON original.id = mail."orderMailId"
          WHERE ${mailFitsVendorSql(sql`original."vendorId"`, sql`wanted."vendorId"`)}
        )
        SELECT DISTINCT mails."order", refused."purchaseId" AS id
        FROM ${emailLinkDecisionsForEmailsSql(sql`ARRAY(SELECT id FROM mails)`)} refused
        JOIN mails ON mails.id = refused."emailId" AND mails.checksum = refused."evidenceChecksum"
        WHERE refused.active AND refused.authority = ${feedbackAuthority.enum.member}
          AND refused.decision <> ${"linked" satisfies EmailPurchaseDecisionValue}`;

      type PlanNode = {
        "Node Type": string;
        "Index Name"?: string;
        "Shared Hit Blocks"?: number;
        "Shared Read Blocks"?: number;
        Plans?: PlanNode[];
      };
      const collectIndexes = (node: PlanNode): string[] => [
        ...(node["Index Name"] ? [node["Index Name"]] : []),
        ...(node.Plans ?? []).flatMap(collectIndexes),
      ];
      const sharedBuffers = (node: PlanNode) =>
        (node["Shared Hit Blocks"] ?? 0) + (node["Shared Read Blocks"] ?? 0);

      const [{ rows: newExplain }, { rows: legacyExplain }] = await Promise.all(
        [
          getDb(ctx.db).execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
            sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${newQuery}`,
          ),
          getDb(ctx.db).execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
            sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${legacyQuery}`,
          ),
        ],
      );
      const newPlan = newExplain[0]!["QUERY PLAN"][0].Plan;
      const legacyPlan = legacyExplain[0]!["QUERY PLAN"][0].Plan;

      expect(collectIndexes(newPlan)).toContain("Email_live_orderKeys_gin_idx");
      expect(sharedBuffers(newPlan)).toBeLessThan(sharedBuffers(legacyPlan));
      expect(await refusedPurchases(ctx.db, orderIds)).toEqual(
        new Map([[targetOrder.id, new Set([refusedTarget.id])]]),
      );
    });
  });
});
