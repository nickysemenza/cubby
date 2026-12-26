/** An old charge its bank gave no status can be a duplicate, and the fold a
 * member chooses has a way back through MCP that restores every row. */
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readLiveDuplicateFold } from "~/domains/purchase-money/server/repo/duplicate-fold";
import { openGroupedDuplicateSettlementReview } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { householdDaysAgo } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
} from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createMcpServer } from "./server";

describe("duplicate fold of charges without a bank status", () => {
  const ctx = withTestDb();

  /** A $90 order, and its two shipments booked apart as bare charges. */
  async function seed(daysAgo: number) {
    const date = householdDaysAgo(daysAgo);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Parcel Store",
    });
    const book = async (
      orderId: string | null,
      lines: Pick<
        typeof expense.$inferInsert,
        "name" | "cost" | "costType" | "trade" | "bookingTransactionCode"
      >[],
    ) => {
      const [row] = await createPurchaseEventRecords(ctx.db, "purchase", [
        {
          vendorId: vendor.id,
          date,
          orderId,
          statedTotal: orderId ? 9000n : null,
          purchaserOverrideId: member.id,
          notes: orderId ? "Synthetic order note" : "Synthetic charge note",
        },
      ]);
      await createPurchaseEventRecords(
        ctx.db,
        "expense",
        lines.map((line) => ({
          ...line,
          purchaseId: row!.id,
          date,
          economicRole: "vendor" as const,
          lineBasis: orderId ? ("item_line" as const) : ("allocation" as const),
          lineKind: "principal" as const,
        })),
      );
      return row!;
    };
    const order = await book("SYNTH-PARCELS", [
      {
        name: "Synthetic lamp",
        cost: 5000n,
        costType: "tools",
        trade: "electrical",
      },
      {
        name: "Synthetic paint",
        cost: 4000n,
        costType: "materials",
        trade: "finishes",
      },
    ]);
    const charges = [];
    for (const cost of [3000n, 6000n]) {
      const charge = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "observed",
        transactionDate: date,
        amount: cost,
        merchant: vendor.name,
      });
      const lump = await book(null, [
        {
          name: vendor.name,
          cost,
          costType: "materials",
          trade: "other",
          bookingTransactionCode: charge.shortcode,
        },
      ]);
      await createPurchaseEventRecords(
        ctx.db,
        "FinancialTransactionAllocation",
        [
          {
            purchaseId: lump.id,
            transactionId: charge.id,
            amountMinor: cost,
            confirmsMerchant: true,
          },
        ],
      );
      charges.push(charge);
    }
    const ids = async () =>
      (
        await getDb(ctx.db)
          .select({ id: purchase.id })
          .from(purchase)
          .where(eq(purchase.vendorId, vendor.id))
      ).map(({ id }) => id);
    /** Every live row of the order and both charges, without write times. */
    const books = async () => {
      const db = getDb(ctx.db);
      const own = await ids();
      const rows = await Promise.all([
        db
          .select()
          .from(purchase)
          .where(and(inArray(purchase.id, own), isNull(purchase.deletedAt)))
          .orderBy(asc(purchase.id)),
        db
          .select()
          .from(expense)
          .where(
            and(inArray(expense.purchaseId, own), isNull(expense.deletedAt)),
          )
          .orderBy(asc(expense.id)),
        db
          .select()
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(financialTransactionAllocation.purchaseId, own),
              isNull(financialTransactionAllocation.deletedAt),
            ),
          )
          .orderBy(asc(financialTransactionAllocation.id)),
      ]);
      return rows.map((table) =>
        table.map(({ updatedAt: _updatedAt, ...row }) => row),
      );
    };
    return { order, charges, books };
  }

  async function openCard(
    orderId: string,
    choice: "merge_same" | "keep_distinct" = "merge_same",
  ) {
    const opened = await openGroupedDuplicateSettlementReview(ctx.db, orderId);
    expect(opened.kind).toBe("review_opened");
    const [card] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.status, "open"));
    const action = card!.actions.find(({ kind }) => kind === choice)!;
    return () =>
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card!.id,
          actionId: action.id,
        },
        { memberPartyId: card!.memberPartyId },
      );
  }

  const undo = (input: { purchaseId: string; reconcileId: string }) =>
    callMcpTool(
      createMcpServer(),
      "finance",
      { action: "undo_duplicate_fold", input },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );

  it("asks nothing while the charges are young", async () => {
    const { order } = await seed(5);
    expect(
      await openGroupedDuplicateSettlementReview(ctx.db, order.id),
    ).toEqual({ kind: "noop", reason: "no_duplicate_settlement_candidates" });
  });

  it("folds old charges on a member's answer and restores every row on Undo", async () => {
    const { order, books } = await seed(40);
    const before = await books();
    const answer = await openCard(order.id);
    expect(await books()).toEqual(before);

    await answer();
    const [purchases, lines, allocations] = await books();
    expect(purchases).toHaveLength(1);
    expect(lines).toHaveLength(2);
    expect(allocations).toHaveLength(2);

    const reconcileId = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    const input = { purchaseId: order.shortcode, reconcileId };
    const undone = await undo(input);
    expect(undone.structuredContent).toMatchObject({
      purchaseId: order.shortcode,
      replayed: false,
    });
    expect(await books()).toEqual(before);
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();

    expect((await undo(input)).structuredContent).toMatchObject({
      replayed: true,
    });
    expect(await books()).toEqual(before);
    expect((await undo({ ...input, reconcileId: randomUUID() })).isError).toBe(
      true,
    );
  });

  const questions = async () =>
    (
      await getDb(ctx.db)
        .select()
        .from(needsYouQuestion)
        .orderBy(asc(needsYouQuestion.createdAt))
    ).map(({ status }) => status);

  it("asks about the same charges again after each Undo", async () => {
    const { order, books } = await seed(40);
    const before = await books();
    let answer = await openCard(order.id);
    for (const answered of [["answered"], ["answered", "answered"]]) {
      await answer();
      expect(await questions()).toEqual(answered);
      const reconcileId = await readLiveDuplicateFold(ctx.db, order.shortcode);
      await undo({ purchaseId: order.shortcode, reconcileId: reconcileId! });
      expect(await books()).toEqual(before);
      expect(await questions()).toEqual([...answered, "open"]);
      // The next pass keeps that question and adds none.
      await convergeFinanceDuplicatesPage(ctx.db);
      expect(await questions()).toEqual([...answered, "open"]);
      answer = await openCard(order.id);
    }
  });

  it("asks on the next pass about a pair undone without a new question", async () => {
    const { order } = await seed(40);
    await (
      await openCard(order.id)
    )();
    const reconcileId = await readLiveDuplicateFold(ctx.db, order.shortcode);
    await undo({ purchaseId: order.shortcode, reconcileId: reconcileId! });
    await getDb(ctx.db)
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.status, "open"));
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await questions()).toEqual(["answered", "open"]);
  });

  it("leaves Keep distinct answered", async () => {
    const { order } = await seed(40);
    await (
      await openCard(order.id, "keep_distinct")
    )();
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await questions()).toEqual(["answered"]);
  });

  it.each(["charge", "order"] as const)(
    "refuses the fold when the %s changed after the question",
    async (changed) => {
      const { order, charges, books } = await seed(40);
      const answer = await openCard(order.id);
      const db = getDb(ctx.db);
      if (changed === "charge")
        await db
          .update(financialTransaction)
          .set({ merchant: "Synthetic Other Store" })
          .where(eq(financialTransaction.id, charges[0]!.id));
      else
        await db
          .update(expense)
          .set({ cost: 5100n })
          .where(eq(expense.name, "Synthetic lamp"));
      const before = await books();
      await expect(answer()).rejects.toThrow(/candidates changed/u);
      expect(await books()).toEqual(before);
    },
  );
});
