/** A charge meets an order whose mails print a number but no total. One order
 * must stay one Purchase, and a wrong join must be easy to take back for good. */
import { financialBookingInput } from "@cubby/schemas/financial-booking";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import {
  liveExpenseCents,
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  importReviewGap,
  openImportReviewSql,
} from "~/domains/run/server/repo/import-review-read";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  financialTransactionAllocation,
  needsYouQuestion,
  orderMailEvent,
  purchase,
} from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { readLiveDuplicateFold } from "./duplicate-fold";
import {
  commitFinancialBooking,
  previewFinancialBooking,
} from "./financial-booking";
import { previewFinancialBookingBatch } from "./financial-booking-batch";
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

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

  type World = Awaited<ReturnType<typeof world>>;
  it.each<[string, (w: World) => Promise<unknown>, string?]>([
    ["a second open order", (w) => w.order("SYNTH-OPEN-2")],
    [
      "another Purchase of that member",
      (w) => w.order("SYNTH-PAID", { statedTotal: 9900n }),
    ],
    ["a posted refund", (w) => w.charge({ kind: "refund", amount: -1500n })],
    ["another unbooked charge", (w) => w.charge({ amount: 1800n })],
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
    await answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: card!.id,
      actionId: card!.actions.find(({ kind }) => kind === choice)!.id,
    });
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

  it("knows the order's member from its mail, and asks when nothing names one", async () => {
    const w = await world();
    const order = await w.order("SYNTH-OPEN-1", { purchaserOverrideId: null });
    const paid = await w.charge();
    await w.reconcile(paid);
    expect((await w.books(paid)).held).toEqual([]);
    expect(await openQuestions()).toHaveLength(1);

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
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: w.party.id,
        vendorId: w.vendor.id,
        messageId: "synthetic-confirmation",
        checksum: "d".repeat(64),
        subject: "Order SYNTH-OPEN-1 confirmed",
        bodyText: `Order SYNTH-OPEN-1. Mug $${total - 12}.00. Bowl $12.00. Order total: $${total}.00`,
        receivedAt: new Date(`${ORDERED}T18:00:00Z`),
      });
      const importing = memberImport(ctx.db, ctx.actor, {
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
                currency: "USD",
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
      });
      const conflicts = total !== 42;
      const outcome = await importing.then(
        ({ committed }) => committed.items[0]!.outcome,
        (error: Error) => error.message,
      );
      // A mail that disagrees imports nothing and stays with the member.
      expect(outcome).toContain(
        !conflicts ? "updated" : byMail ? "ask the member" : "conflict",
      );

      expect(await w.books(paid)).toEqual({
        held: [{ purchaseId: order.id, cents: 4200n }],
        purchases: 1,
      });
      expect(await liveExpenseCents(ctx.db, order.id)).toEqual(
        conflicts ? [4200] : [1200, 3000],
      );
      const reviews = await getDb(ctx.db)
        .select({ kind: importReviewGap.kind })
        .from(importReviewGap)
        .where(openImportReviewSql(importReviewGap));
      expect(reviews).toEqual(
        conflicts && !byMail ? [{ kind: "source_financial_changed" }] : [],
      );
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
});
