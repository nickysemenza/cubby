/** A charge meets an order whose mails print a number but no total. One order
 * must stay one Purchase, and a wrong join must be easy to take back for good. */
import { financialBookingInput } from "@cubby/schemas/financial-booking";
import {
  parseShortcodeFor,
  type PurchaseId,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import { updateExpense } from "~/domains/expense/server/repo/crud";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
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
import { receiptsToRead } from "~/domains/retailer-capture/server/repo/repair-admission";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { listSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import { decideStatement } from "~/domains/transaction-import/server/repo/statement-decisions";
import { acceptStatementHistory } from "~/domains/transaction-import/server/repo/statement-history";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  entityIdentity,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  orderMailEvent,
  purchase,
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
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

const ORDERED = "2026-10-01";

const pays = (amount: number, cardLastFour?: string, chargedAt?: string) => ({
  amount,
  cardLastFour,
  ...(chargedAt && { chargedAt }),
});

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
    }).then(
      ({ committed }) => committed.items[0]!.outcome,
      (error: Error) => error.message,
    );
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

  const openQuestions = () =>
    getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.status, "open"));

  const undo = (purchaseId: string, reconcileId: string) =>
    callMcpTool(
      createMcpServer(),
      "finance",
      {
        action: "undo_duplicate_fold",
        input: { purchaseId, reconcileId },
      },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );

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

    const receipt = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    const undone = await undo(order.shortcode, receipt);
    expect(undone.structuredContent).toMatchObject({ replayed: false });
    expect(await liveExpenseCents(ctx.db, order.id)).toEqual([]);
    const apart = await w.books(paid);
    expect(apart).toMatchObject({ held: [{ cents: 4200n }], purchases: 2 });
    expect(apart.held[0]!.purchaseId).not.toBe(order.id);

    await w.reconcile(paid);
    expect(await w.books(paid)).toEqual(apart);
    expect(
      (await undo(order.shortcode, receipt)).structuredContent,
    ).toMatchObject({ replayed: true });
    expect(await w.books(paid)).toEqual(apart);
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();
  });

  it("refuses the Undo once the spending was edited", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1");
    const paid = await w.charge();
    await w.reconcile(paid);
    const receipt = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    await getDb(ctx.db)
      .update(expense)
      .set({ lineBasis: "item_line" })
      .where(eq(expense.purchaseId, order.id));
    const refused = await undo(order.shortcode, receipt);
    expect(refused.isError).toBe(true);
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
    expect(await openQuestions()).toHaveLength(1);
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
      const receipt = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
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
      expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBe(
        conflicts ? receipt : null,
      );
      if (!conflicts) return;
      // The other total shows the join was wrong, so its Undo still works.
      const undone = await undo(order.shortcode, receipt);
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
    answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: question.id,
      actionId: question.actions.find((action) => action.kind === kind)!.id,
    });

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
        await undo(
          order.shortcode,
          (await readLiveDuplicateFold(ctx.db, order.shortcode))!,
        );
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
        payments?: ({ amount: number } & Partial<ReturnType<typeof pays>>)[];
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
    const live = async () =>
      (
        await getDb(ctx.db)
          .select({ id: purchase.id })
          .from(purchase)
          .where(isNull(purchase.deletedAt))
      )
        .map(({ id }) => id)
        .toSorted();
    /** Every cent spent, whichever Purchase holds it. */
    const spent = async () =>
      (
        await getDb(ctx.db)
          .select({ cost: expense.cost })
          .from(expense)
          .where(isNull(expense.deletedAt))
      ).map(({ cost }) => cost);
    const editLine = (purchaseId: PurchaseId) =>
      changeExpenses(purchaseId, { name: "Synthetic present" });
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

    it.each([
      ["the total its mail prints", { total: 4.2 }],
      ["the one payment its mail prints", { payments: [{ amount: 4.2 }] }],
    ])("joins by %s, and stays apart after Undo", async (_name, printed) => {
      const w = await world();
      const lump = await booked(w);
      const order = await w.order("SYNTH-OPEN-1", {
        itemizationExpectation: "required",
      });
      await read(w, order, printed);
      const member = {
        userId: ctx.actor.userId,
        ledgerPartyId: w.party.id,
      };
      const toRead = async () =>
        (await receiptsToRead(ctx.db, member)).map(({ id }) => id);
      expect(await toRead()).not.toContain(order.id);

      expect(await sweep()).toMatchObject({ merged: 1, questionsOpened: 0 });
      expect(await live()).toEqual([order.id]);
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([420]);
      expect(await spent()).toEqual([420n]);
      expect(await toRead()).toContain(order.id);

      // Items that came and went again leave the same charge, newly dated.
      await getDb(ctx.db)
        .update(expense)
        .set({ updatedAt: new Date("2030-01-01T00:00:00Z") });
      const receipt = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
      const undone = await undo(order.shortcode, receipt);
      expect(undone.structuredContent).toMatchObject({
        restoredPurchaseIds: [lump.shortcode],
        replayed: false,
      });
      expect(await live()).toEqual([lump.id, order.id].toSorted());
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([]);
      expect(await liveExpenseCents(ctx.db, lump.id)).toEqual([420]);
      expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();

      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      expect(await live()).toEqual([lump.id, order.id].toSorted());
    });

    it("joins an edited line, and Undo gives it back as edited", async () => {
      const w = await world();
      const lump = await booked(w);
      await editLine(lump.id);
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      const lines = () => getDb(ctx.db).select().from(expense);
      expect(await sweep()).toMatchObject({ merged: 1, questionsOpened: 0 });
      expect(await lines()).toMatchObject([
        { purchaseId: order.id, name: "Synthetic present", cost: 420n },
      ]);
      await undo(
        order.shortcode,
        (await readLiveDuplicateFold(ctx.db, order.shortcode))!,
      );
      expect(await lines()).toMatchObject([
        { purchaseId: lump.id, name: "Synthetic present", cost: 420n },
      ]);
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
    });

    it("joins by the order number on the bank line, without a total", async () => {
      const w = await world();
      const lump = await booked(w);
      await booked(w, "2026-10-03");
      const order = await w.order("R700100200");
      await getDb(ctx.db)
        .update(financialTransaction)
        .set({ rawDescription: "SYNTHETIC INC700100200 SPRINGFIELD" })
        .where(
          inArray(
            financialTransaction.id,
            getDb(ctx.db)
              .select({ id: financialTransactionAllocation.transactionId })
              .from(financialTransactionAllocation)
              .where(eq(financialTransactionAllocation.purchaseId, lump.id)),
          ),
        );
      expect(await sweep()).toMatchObject({ merged: 1, questionsOpened: 0 });
      expect(await live()).not.toContain(lump.id);
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual([420]);
    });

    it.each<[string, number, (w: World, lump: PurchaseId) => Promise<unknown>]>(
      [
        ["two charges fit", 1, (w) => booked(w, "2026-10-05")],
        [
          "two orders fit",
          2,
          async (w) =>
            read(w, await w.order("SYNTH-OPEN-2"), {
              payments: [{ amount: 4.2 }],
            }),
        ],
        [
          "an equal charge is not booked yet",
          1,
          (w) => w.charge({ amount: 420n }),
        ],
        [
          "an equal charge is booked to another order",
          1,
          (w) => booked(w, "2026-10-05", { orderId: "S-2" }),
        ],
        [
          "an equal charge has a total of its own",
          1,
          (w) => booked(w, "2026-10-05", { statedTotal: 420n }),
        ],
        [
          "a charge of another amount names the order",
          1,
          async (w) =>
            printOnBankLine(
              await booked(w, "2026-10-05", { statedTotal: 900n }, 9),
              "SYNTHETIC ORDER #SYNTH-OPEN-1",
            ),
        ],
        [
          "an order with the same total is not paid yet",
          1,
          (w) => w.order("SYNTH-OPEN-2", { statedTotal: 420n }),
        ],
        [
          "an edit gave the charge's line another project than the order's",
          1,
          async (_w, lump) => {
            const [own, other] = await Promise.all(
              ["Synthetic shed", "Synthetic fence"].map((name) =>
                insertFieldsFixture(ctx.db, "project", { name }),
              ),
            );
            await getDb(ctx.db)
              .update(purchase)
              .set({ defaultProjectId: own!.id })
              .where(eq(purchase.orderId, "SYNTH-OPEN-1"));
            await changeExpenses(lump, { projectId: other!.id });
          },
        ],
      ],
    )("asks when %s", async (_name, cards, beside) => {
      const w = await world();
      const lump = await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 4.2 });
      await beside(w, lump.id);
      const before = await live();
      expect(await sweep()).toMatchObject({ merged: 0 });
      expect(await live()).toEqual(before);
      const questions = await openQuestions();
      expect(questions).toHaveLength(cards);
      expect(questions[0]).toMatchObject({ urgency: "alert" });
    });

    it("asks when no total is known, joins by one press and takes it back", async () => {
      const w = await world();
      const lump = await booked(w);
      await editLine(lump.id);
      const order = await w.order("SYNTH-OPEN-1");
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
      expect(card!.prompt).toContain("SYNTH-OPEN-1");
      expect(card!.prompt).toContain("Cubby found no total in its mail");
      expect(card!.actions.map(({ kind, label }) => [kind, label])).toEqual([
        ["merge_same", "Paid by $4.20 on 2026-10-02"],
        ["keep_distinct", "None of these"],
      ]);
      await answer(card!, "merge_same");
      expect(await openQuestions()).toEqual([]);
      expect(await live()).toEqual([order.id]);
      expect(await spent()).toEqual([420n]);

      await undo(
        order.shortcode,
        (await readLiveDuplicateFold(ctx.db, order.shortcode))!,
      );
      expect(await live()).toEqual([lump.id, order.id].toSorted());
      const lines = await getDb(ctx.db).select().from(expense);
      expect(lines).toMatchObject([
        { purchaseId: lump.id, name: "Synthetic present", cost: 420n },
      ]);
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
    });

    it("never asks again after None of these", async () => {
      const w = await world();
      const lump = await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await sweep();
      const [card] = await openQuestions();
      await answer(card!, "keep_distinct");
      await read(w, order, { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      expect(await live()).toEqual([lump.id, order.id].toSorted());
      expect(await openQuestions()).toEqual([]);
    });

    it.each<
      [
        string,
        (w: World) => Promise<Partial<typeof purchase.$inferInsert>>,
        boolean,
      ]
    >([
      ["its mail says nothing was left to pay", async () => ({}), true],
      [
        "the charge is another member's",
        async () => ({
          purchaserOverrideId: (
            await insertFieldsFixture(ctx.db, "ledgerParty", {
              name: "Synthetic other member",
              kind: "member",
            })
          ).id,
        }),
        false,
      ],
      [
        "the charge is another order's",
        async () => ({ orderId: "S-2" }),
        false,
      ],
    ])("neither joins nor asks when %s", async (_name, own, nothingDue) => {
      const w = await world();
      const lump = await booked(w, "2026-10-02", await own(w));
      const order = await w.order("SYNTH-OPEN-1");
      if (nothingDue) await linkMail(w, order, { nothingDue: true });
      else await read(w, order, { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
      expect(await live()).toEqual([lump.id, order.id].toSorted());
    });

    const printOnBankLine = (
      lump: { id: PurchaseId },
      rawDescription: string,
    ) =>
      getDb(ctx.db)
        .update(financialTransaction)
        .set({ rawDescription })
        .where(
          inArray(
            financialTransaction.id,
            getDb(ctx.db)
              .select({ id: financialTransactionAllocation.transactionId })
              .from(financialTransactionAllocation)
              .where(eq(financialTransactionAllocation.purchaseId, lump.id)),
          ),
        );
    const undoJoin = async (order: { shortcode: PurchaseShortcode }) =>
      undo(
        order.shortcode,
        (await readLiveDuplicateFold(ctx.db, order.shortcode))!,
      );

    it.each([
      ["R700100200-1", "SYNTHETIC R700100200-2"],
      ["SYNTH-OPEN-1", "SYNTHETIC ORDER #S900800700"],
      ["R700100200-1", "SYNTHETIC ORDER #S700100200-1"],
      ["R700100200-1", "SYNTHETIC ORDER #XYZ-42"],
      ["R700100200", "SYNTHETIC ORDER NO. S700100200"],
    ])(
      "neither joins nor offers to %s a charge named %s",
      async (orderId, line) => {
        const w = await world();
        const lump = await booked(w);
        await printOnBankLine(lump, line);
        const order = await w.order(orderId);
        await read(w, order, { total: 4.2 });
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
        expect(await live()).toEqual([lump.id, order.id].toSorted());
      },
    );

    it.each<[string, string, Parameters<typeof read>[2][]]>([
      ["prints two payments", "", [{ payments: [pays(4.2), pays(4.2)] }]],
      ["prints two totals", "R700100200", [{ total: 6 }, { total: 7.5 }]],
      [
        "prints two payments",
        "R700100200",
        [{ payments: [pays(2), pays(2.2)] }],
      ],
      ["prints euros", "R700100200", [{ total: 4.2, currency: "EUR" }]],
      [
        "prints another account's card",
        "",
        [{ payments: [pays(4.2, "1111")] }],
      ],
      [
        "prints another account's card",
        "R700100200",
        [{ payments: [pays(4.2, "1111")] }],
      ],
      ["prints its total", "ORDER #XYZ-42 ORDER #S900800700", [{ total: 4.2 }]],
      [
        "prints payments on two days",
        "",
        [
          { payments: [pays(4.2, undefined, "2026-10-01T18:00:00Z")] },
          { payments: [pays(4.2, undefined, "2026-10-04T18:00:00Z")] },
        ],
      ],
      [
        "prints payments with two cards",
        "",
        [{ payments: [pays(4.2, "8888")] }, { payments: [pays(4.2, "9999")] }],
      ],
    ])("asks when the mail %s, bank line %s", async (_name, line, readings) => {
      const w = await world();
      await getDb(ctx.db)
        .update(financialAccount)
        .set({
          cardNumbers: [
            {
              last4: "1111",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        })
        .where(eq(financialAccount.id, w.card.id));
      const lump = await booked(w);
      await printOnBankLine(lump, `SYNTHETIC ${line}`);
      const order = await w.order("R700100200");
      for (const printed of readings) await read(w, order, printed);
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      expect(await live()).toEqual([lump.id, order.id].toSorted());
    });

    it("joins when no account has the card its mails print", async () => {
      const w = await world();
      await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      const payment = pays(4.2, "9999", "2026-10-01T18:00:00Z");
      await read(w, order, { payments: [payment] });
      await read(w, order, { payments: [payment] });
      expect(await sweep()).toMatchObject({ merged: 1, questionsOpened: 0 });
    });

    it.each<[string, number, (string | null)[]]>([
      ["joins", 1, [null]],
      ["asks", 0, [null, null]],
      ["asks", 0, ["2026-01-31", null]],
    ])(
      "%s (%i merged) when the printed card ends on accounts as %j",
      async (_name, merged, ends) => {
        const w = await world();
        const lump = await booked(w);
        const [paid] = await getDb(ctx.db)
          .select({ accountId: financialTransaction.accountId })
          .from(financialTransaction);
        for (const [index, validTo] of ends.entries())
          await getDb(ctx.db)
            .update(financialAccount)
            .set({
              cardNumbers: [
                {
                  last4: "1111",
                  kind: "primary",
                  validFrom: null,
                  validTo,
                  note: null,
                },
              ],
            })
            .where(
              eq(financialAccount.id, index ? w.card.id : paid!.accountId),
            );
        const order = await w.order("SYNTH-OPEN-1");
        await read(w, order, { payments: [pays(4.2, "1111")] });
        expect(await sweep()).toMatchObject({
          merged,
          questionsOpened: 1 - merged,
        });
        expect((await live()).includes(lump.id)).toBe(!merged);
      },
    );

    /** A member refuses this charge for a mail that prints this order number. */
    const refuse = async (
      w: World,
      lump: { id: PurchaseId },
      vendorId: World["vendor"]["id"],
      number: string,
    ) => {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: w.party.id,
        vendorId,
        messageId: "synthetic-refused",
        checksum: "b".repeat(64),
        orderKeys: [number],
      });
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: mail.id,
          event: "shipped",
          orderId: number,
          sourceKey: "synthetic-refused-event",
          payload: {},
        })
        .returning();
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event!.id,
          purchaseId: lump.id,
          decision: "distinct",
          evidenceChecksum: mail.rawChecksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "member",
        },
        "member",
      );
    };

    it("asks about an equal charge beside the one its member refused", async () => {
      const w = await world();
      await refuse(w, await booked(w), w.vendor.id, "SYNTH-OPEN-1");
      await booked(w, "2026-10-04");
      await read(w, await w.order("SYNTH-OPEN-1"), { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
      expect(card!.actions.map(({ label }) => label)).toEqual([
        "Paid by $4.20 on 2026-10-04",
        "None of these",
      ]);
    });

    it("asks about an equal charge beside one that is none of these", async () => {
      const w = await world();
      await booked(w);
      const order = await w.order("SYNTH-OPEN-1");
      await sweep();
      await answer((await openQuestions())[0]!, "keep_distinct");
      await booked(w, "2026-10-04");
      await read(w, order, { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
    });

    it("ignores a refusal for another store's mail with the same number", async () => {
      const w = await world();
      const store = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic other store",
      });
      const lump = await booked(w);
      await printOnBankLine(lump, "SYNTHETIC R700100200");
      await booked(w, "2026-10-04");
      await refuse(w, lump, store.id, "R700100200");
      await read(w, await w.order("R700100200"), { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
      expect(card!.actions[0]!.label).toBe("Paid by $4.20 on 2026-10-02");
    });

    it.each(["read in the mail", "copied from the order and withdrawn"])(
      "keeps a charge its member refused for a mail apart: number %s",
      async (source) => {
        const w = await world();
        const lump = await booked(w);
        const order = await w.order("SYNTH-OPEN-1");
        const inMail = source === "read in the mail";
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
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
        expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 0 });
        expect(await live()).toEqual([lump.id, order.id].toSorted());
      },
    );

    it.each<
      [string, (amount: number) => Partial<typeof purchase.$inferInsert>]
    >([
      ["", () => ({})],
      [" with totals", (amount) => ({ statedTotal: BigInt(amount * 100) })],
      [" of other orders", (amount) => ({ orderId: `S-${amount}` })],
    ])("asks when charges%s add up to the total too", async (_name, own) => {
      const w = await world();
      await booked(w, "2026-10-02", {}, 40);
      await booked(w, "2026-10-03", own(15), 15);
      await booked(w, "2026-10-04", own(25), 25);
      const order = await w.order("SYNTH-OPEN-1");
      await read(w, order, { total: 40 });
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
      expect(card!.actions.map(({ label }) => label)).toEqual([
        "Paid by $40.00 on 2026-10-02",
        "None of these",
      ]);
    });

    it.each(["another person", "another weight"])(
      "keeps who the line is for when it became %s before Undo",
      async (change) => {
        const w = await world();
        const lump = await booked(w);
        const [line] = await getDb(ctx.db).select().from(expense);
        const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
          name: "Synthetic other member",
          kind: "member",
        });
        const isFor = (party: { shortcode: string }, weight: number) =>
          updateExpense(
            ctx.db,
            parseShortcodeFor("expense", line!.shortcode),
            {
              beneficiaries: [
                {
                  partyId: parseShortcodeFor("ledgerParty", party.shortcode),
                  weight,
                },
              ],
            },
            ctx.actor,
          );
        await isFor(w.party, 1);
        const order = await w.order("SYNTH-OPEN-1");
        await read(w, order, { total: 4.2 });
        expect(await sweep()).toMatchObject({ merged: 1 });
        const [party, weight] =
          change === "another weight" ? [w.party, 3] : [other, 1];
        await isFor(party, weight);
        expect((await undoJoin(order)).isError).toBeFalsy();
        expect(await liveExpenseCents(ctx.db, lump.id)).toEqual([420]);
        expect(
          await getDb(ctx.db)
            .select({
              party: expenseAttribution.ledgerPartyId,
              weight: expenseAttribution.weight,
            })
            .from(expenseAttribution)
            .where(isNull(expenseAttribution.deletedAt)),
        ).toEqual([{ party: party.id, weight }]);
      },
    );

    it("refuses Undo once a record it would give back went elsewhere", async () => {
      const w = await world();
      const lump = await booked(w);
      const absorbed = await booked(w, "2026-08-01");
      const pointTo = (id: PurchaseId) =>
        getDb(ctx.db)
          .update(entityIdentity)
          .set({ mergedIntoId: id, deletedAt: new Date() })
          .where(eq(entityIdentity.id, absorbed.id));
      await pointTo(lump.id);
      const order = await w.order("SYNTH-OPEN-1");
      const elsewhere = await w.order("SYNTH-ELSEWHERE", {
        date: "2026-08-01",
      });
      await read(w, order, { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 1 });
      await pointTo(elsewhere.id);
      expect((await undoJoin(order)).isError).toBe(true);
      expect(await live()).toContain(order.id);
      expect(await live()).not.toContain(lump.id);
    });

    it.each([true, false])(
      "refuses Undo once a document that came along changed: %s",
      async (isChanged) => {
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
        expect(await sweep()).toMatchObject({ merged: 1 });
        await (isChanged &&
          reclassifyPurchaseDocument(
            ctx.db,
            {
              purchaseId: order.shortcode,
              imageId: image.shortcode,
              documentKind: "invoice",
            },
            ctx.actor,
          ));
        expect(!!(await undoJoin(order)).isError).toBe(isChanged);
        expect((await live()).includes(lump.id)).toBe(!isChanged);
      },
    );

    it("gives each value the join wrote back by itself", async () => {
      const w = await world();
      const [own, other] = await Promise.all(
        ["Synthetic shed", "Synthetic fence"].map((name) =>
          insertFieldsFixture(ctx.db, "project", { name }),
        ),
      );
      const lump = await booked(w, "2026-10-02", {
        defaultProjectId: own!.id,
        notes: "Synthetic note",
      });
      const order = await w.order("SYNTH-OPEN-1", {
        defaultProjectId: other!.id,
      });
      await read(w, order, { total: 4.2 });
      expect(await sweep()).toMatchObject({ merged: 1 });
      const joinedLine = await getDb(ctx.db).select().from(expense);
      expect(joinedLine).toMatchObject([{ projectId: own!.id }]);
      await updatePurchase(
        ctx.db,
        order.shortcode,
        { displayLabel: "Synthetic label" },
        ctx.actor,
      );
      expect((await undoJoin(order)).isError).toBeFalsy();
      expect(await getDb(ctx.db).select().from(expense)).toMatchObject([
        { purchaseId: lump.id, projectId: null },
      ]);
      const [after] = await getDb(ctx.db)
        .select()
        .from(purchase)
        .where(eq(purchase.id, order.id));
      expect(after).toMatchObject({
        notes: null,
        displayLabel: "Synthetic label",
        defaultProjectId: other!.id,
      });
    });

    it("leaves proven pairs beyond the limit to the next run, unasked", async () => {
      const w = await world();
      for (const n of [1, 2, 3, 4, 5, 6, 7]) {
        const amount = 40 + n;
        await booked(w, "2026-10-02", {}, amount);
        await read(w, await w.order(`SYNTH-OPEN-${n}`), { total: amount });
      }
      const first = await sweep();
      expect(first).toMatchObject({
        merged: 6,
        questionsOpened: 0,
        remaining: 1,
      });
      expect(
        await convergeFinanceDuplicatesPage(ctx.db, { after: first.next }),
      ).toMatchObject({ merged: 1, questionsOpened: 0, remaining: 0 });
    });

    it("refuses only the charges it shows, and tells equal ones apart", async () => {
      const w = await world();
      const lumps = [];
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9])
        lumps.push(await booked(w, "2026-10-02", {}, n < 3 ? 40 : 40 + n));
      await w.order("SYNTH-OPEN-1");
      expect(await sweep()).toMatchObject({ merged: 0, questionsOpened: 1 });
      const [card] = await openQuestions();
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
    expect(await printLater(w, 42, true, "EUR")).toContain("ask the member");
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
    const undone = await undo(
      order.shortcode,
      (await readLiveDuplicateFold(ctx.db, order.shortcode))!,
    );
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
});
