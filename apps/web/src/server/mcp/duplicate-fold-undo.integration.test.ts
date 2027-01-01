/** An old charge its bank gave no status can be a duplicate, and the fold a
 * member chooses has a way back through MCP that restores every row. */
import { randomUUID } from "node:crypto";

import { purchaseSeparationPreview } from "@cubby/schemas/financial-booking";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readLiveDuplicateFold } from "~/domains/purchase-money/server/repo/duplicate-fold";
import {
  computeGroupedReconcileUndoDigest,
  GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX,
  groupedReconcileUndoReceiptSchema,
} from "~/domains/purchase-money/server/repo/grouped-separation";
import {
  applyGroupedDuplicateSettlementReconcile,
  loadDistinctPurchaseIds,
  openGroupedDuplicateSettlementReview,
  undoGroupedDuplicateSettlementReconcile,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { householdDaysAgo } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { withDecisionScopeRekey } from "~/server/db/owned-columns";
import {
  auditLog,
  decision,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
} from "~/server/db/schema";
import { readWriteReceiptHeader } from "~/server/db/write-recorder";
import {
  writeReceipt,
  writeReceiptEntry,
} from "~/server/db/write-recorder-schema";
import { runUndoMerge } from "~/server/generic/merge/operations/merge-undo.server";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";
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
    /** Every live row of the order and both charges. */
    const books = async ({ keepWriteTimes = false } = {}) => {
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
      return keepWriteTimes
        ? rows
        : rows.map((table) =>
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

  type FoldInput = { purchaseId: string; reconcileId: string };
  const finance = (
    tool: "finance_read" | "finance",
    action: "preview_purchase_separation" | "undo_duplicate_fold",
    input: FoldInput & { expectedState?: string },
  ) =>
    callMcpTool(
      createMcpServer(),
      tool,
      { action, input },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );

  const readPreview = (input: FoldInput) =>
    finance("finance_read", "preview_purchase_separation", input);
  const preview = async (input: FoldInput) =>
    purchaseSeparationPreview.parse(
      (await readPreview(input)).structuredContent,
    );
  const undo = (input: FoldInput & { expectedState: string }) =>
    finance("finance", "undo_duplicate_fold", input);

  async function auditReceiptId(orderId: string, reconcileId: string) {
    const [row] = await getDb(ctx.db)
      .select({
        id: sql<string>`${auditLog.changes} #>> '{mergeReceiptId,to}'`,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, orderId),
          sql`${auditLog.changes} #>> '{reconcileId,to}' = ${reconcileId}`,
        ),
      );
    expect(row?.id).toBeTruthy();
    return row!.id;
  }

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
    const folded = await books();
    const [purchases, lines, allocations] = folded;
    expect(purchases).toHaveLength(1);
    expect(lines).toHaveLength(2);
    expect(allocations).toHaveLength(2);

    const reconcileId = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    const input = { purchaseId: order.shortcode, reconcileId };
    const stateBeforePreview = await books({ keepWriteTimes: true });
    const auditCount = await getDb(ctx.db).$count(auditLog);
    const state = await preview(input);
    expect(state).toMatchObject({ beforeMinor: "9000", afterMinor: "18000" });
    expect(await books({ keepWriteTimes: true })).toEqual(stateBeforePreview);
    expect(await getDb(ctx.db).$count(auditLog)).toBe(auditCount);
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBe(
      reconcileId,
    );
    expect(await questions()).toEqual(["answered"]);

    const reviewed = { ...input, expectedState: state.expectedState };
    const undone = await undo(reviewed);
    expect(undone.structuredContent).toMatchObject({
      purchaseId: order.shortcode,
      replayed: false,
    });
    expect(await books()).toEqual(before);
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();

    expect((await undo(reviewed)).structuredContent).toMatchObject({
      replayed: true,
    });
    expect(await books()).toEqual(before);
    expect(
      (await readPreview({ ...input, reconcileId: randomUUID() })).isError,
    ).toBe(true);
  });

  const questions = async () =>
    (
      await getDb(ctx.db)
        .select()
        .from(needsYouQuestion)
        .orderBy(asc(needsYouQuestion.createdAt))
    ).map(({ status }) => status);

  async function emptyMergeDonor(
    order: Pick<
      typeof purchase.$inferSelect,
      "vendorId" | "date" | "purchaserOverrideId"
    >,
  ) {
    const [donor] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: order.vendorId,
        date: order.date,
        purchaserOverrideId: order.purchaserOverrideId,
      },
    ]);
    return donor!;
  }

  it("separates grouped charges and lets an earlier merge be undone", async () => {
    const { order, books } = await seed(40);
    const donor = await emptyMergeDonor(order);
    const { receiptId } = await mergePurchases(
      ctx.db,
      { keepId: order.shortcode, mergeIds: [donor.shortcode] },
      ctx.actor,
    );
    expect(receiptId).toBeDefined();
    const before = await books();
    expect(before[0]).toHaveLength(3);
    expect(before[1]).toHaveLength(4);
    const chargeIds = before[0]!
      .map(({ id }) => id)
      .filter((id) => id !== order.id);

    await (
      await openCard(order.id)
    )();
    expect((await books())[1]).toHaveLength(2);
    const reconcileId = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    const foldReceiptId = await auditReceiptId(order.id, reconcileId);
    const input = { purchaseId: order.shortcode, reconcileId };
    const { expectedState } = await preview(input);
    const undone = await undo({ ...input, expectedState });
    expect(undone.structuredContent).toMatchObject({
      purchaseId: order.shortcode,
      replayed: false,
    });
    expect(await books()).toEqual(before);
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();
    expect(
      await runUndoMerge(
        ctx.db,
        { id: order.shortcode, receiptId: foldReceiptId },
        ctx.actor,
      ),
    ).toMatchObject({ status: "undone", alreadyUndone: true });

    expect.soft(await questions()).toEqual(["answered"]);
    expect
      .soft(await loadDistinctPurchaseIds(ctx.db, [`purchase:${order.id}`]))
      .toEqual(new Set(chargeIds));

    const earlierUndo = await runUndoMerge(
      ctx.db,
      { id: order.shortcode, receiptId: receiptId! },
      ctx.actor,
    );
    expect(earlierUndo).toMatchObject({
      status: "undone",
      alreadyUndone: false,
    });
    const [restoredPurchases] = await books();
    expect(restoredPurchases!.map(({ id }) => id)).toContain(donor.id);
    expect(
      await loadDistinctPurchaseIds(ctx.db, [`purchase:${order.id}`]),
    ).toEqual(new Set([donor.id, ...chargeIds]));
  });

  it("keeps the charges distinct after the audit undo and its grouped replay", async () => {
    const { order, books } = await seed(40);
    const before = await books();
    await (
      await openCard(order.id)
    )();
    const reconcileId = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    const receiptId = await auditReceiptId(order.id, reconcileId);
    expect(
      await runUndoMerge(ctx.db, { id: order.shortcode, receiptId }, ctx.actor),
    ).toMatchObject({ status: "undone", alreadyUndone: false });
    expect(
      await undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
        orderPurchaseId: order.id,
        reconcileId,
      }),
    ).toMatchObject({
      replayed: true,
      restoredAllocations: 2,
      restoredBankPurchaseIds: expect.arrayContaining(
        before[0]!
          .filter((row) => row.id !== order.id)
          .map((row) => ("shortcode" in row ? row.shortcode : null)),
      ),
    });
    expect(await books()).toEqual(before);
    expect(await questions()).toEqual(["answered"]);
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await questions()).toEqual(["answered"]);
  });

  it.each(["survivor", "donor"] as const)(
    "separates grouped charges after undoing a later merge with the order as %s",
    async (role) => {
      const { order, books } = await seed(40);
      const donor = await emptyMergeDonor(order);
      const [keepId, mergeId] =
        role === "survivor"
          ? [order.shortcode, donor.shortcode]
          : [donor.shortcode, order.shortcode];
      const before = await books();
      const chargeIds = before[0]!
        .filter(({ id }) => id !== order.id && id !== donor.id)
        .map(({ id }) => id);

      const q = getDb(ctx.db);
      await (
        await openCard(order.id)
      )();
      const reconcileId = (await readLiveDuplicateFold(
        ctx.db,
        order.shortcode,
      ))!;
      const foldReceiptId = await auditReceiptId(order.id, reconcileId);
      const input = { purchaseId: order.shortcode, reconcileId };
      const { receiptId } = await mergePurchases(
        ctx.db,
        { keepId, mergeIds: [mergeId] },
        ctx.actor,
      );
      const merged = await books({ keepWriteTimes: true });
      expect((await readPreview(input)).isError).toBe(true);
      expect(await books({ keepWriteTimes: true })).toEqual(merged);

      expect(
        await runUndoMerge(
          ctx.db,
          { id: keepId, receiptId: receiptId! },
          ctx.actor,
        ),
      ).toMatchObject({ status: "undone", alreadyUndone: false });
      expect(
        await loadDistinctPurchaseIds(ctx.db, [`purchase:${order.id}`]),
      ).toEqual(new Set([donor.id]));

      const beforePreview = await books({ keepWriteTimes: true });
      const decisionCount = await q.$count(decision);
      const separated = await preview(input);
      expect(separated).toMatchObject({
        beforeMinor: "9000",
        afterMinor: "18000",
      });
      expect(await books({ keepWriteTimes: true })).toEqual(beforePreview);
      expect(await q.$count(decision)).toBe(decisionCount);
      expect(
        (await undo({ ...input, expectedState: separated.expectedState }))
          .structuredContent,
      ).toMatchObject({ purchaseId: order.shortcode, replayed: false });
      expect(await books()).toEqual(before);
      expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBeNull();
      expect(
        (await readWriteReceiptHeader(ctx.db, foldReceiptId))?.undoneAt,
      ).toBeInstanceOf(Date);
      expect(
        await loadDistinctPurchaseIds(ctx.db, [`purchase:${order.id}`]),
      ).toEqual(new Set([donor.id, ...chargeIds]));
    },
  );

  it.each(["unrelated decision", "folded pair", "order expense"] as const)(
    "blocks grouped separation after a later merge undo if the %s changed",
    async (changed) => {
      const { order, books } = await seed(40);
      const donor = await emptyMergeDonor(order);
      const charge = (await books())[0]!.find(
        ({ id }) => id !== order.id && id !== donor.id,
      )!;
      await (
        await openCard(order.id)
      )();
      const reconcileId = (await readLiveDuplicateFold(
        ctx.db,
        order.shortcode,
      ))!;
      const foldReceiptId = await auditReceiptId(order.id, reconcileId);
      const input = { purchaseId: order.shortcode, reconcileId };
      const { receiptId } = await mergePurchases(
        ctx.db,
        { keepId: order.shortcode, mergeIds: [donor.shortcode] },
        ctx.actor,
      );
      expect(
        await runUndoMerge(
          ctx.db,
          { id: order.shortcode, receiptId: receiptId! },
          ctx.actor,
        ),
      ).toMatchObject({ status: "undone" });
      const { expectedState } = await preview(input);

      const db = getDb(ctx.db);
      if (changed === "order expense") {
        await db
          .update(expense)
          .set({ cost: 5100n })
          .where(eq(expense.name, "Synthetic lamp"));
      } else {
        const counterpart = changed === "folded pair" ? charge.id : donor.id;
        const [subject, other] = [order.id, counterpart]
          .sort()
          .map((id) => `purchase:${id}`);
        await db.insert(decision).values({
          subject: subject!,
          channel: "identity",
          slot: other!,
          other,
          kind: "distinct",
          actorKind: "member",
          actorId: ctx.actor.userId,
        });
      }
      const before = await books({ keepWriteTimes: true });
      expect((await readPreview(input)).isError).toBe(true);
      expect((await undo({ ...input, expectedState })).isError).toBe(true);
      expect(await books({ keepWriteTimes: true })).toEqual(before);
      expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBe(
        reconcileId,
      );
      expect(
        (await readWriteReceiptHeader(ctx.db, foldReceiptId))?.undoneAt,
      ).toBeNull();
    },
  );

  it("retires a review the recorder restores while separating a direct fold", async () => {
    const { order } = await seed(40);
    await openCard(order.id);
    const [group] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      {
        orderPurchaseId: order.id,
      },
    );
    const { reconcileId } = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        expectedReviewDigest: group!.item.reviewDigest,
        candidateKey: group!.item.candidates[0]!.candidateKey,
      },
    );
    expect(await questions()).toEqual(["dismissed"]);
    await undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
      orderPurchaseId: order.id,
      reconcileId,
    });
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await questions()).toEqual(["dismissed"]);
  });

  it.each(["legacy", "historical shared"] as const)(
    "separates a %s receipt with its original evidence",
    async (kind) => {
      const { order, books } = await seed(40);
      const before = await books();
      await (
        await openCard(order.id)
      )();
      const reconcileId = (await readLiveDuplicateFold(
        ctx.db,
        order.shortcode,
      ))!;
      const receiptId = await auditReceiptId(order.id, reconcileId);
      const db = getDb(ctx.db);
      const [original] = await db
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.subject, `purchase:${order.id}`),
            eq(
              decision.slot,
              `${GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX}${reconcileId}`,
            ),
          ),
        );
      const { mergeReceiptId: _link, ...receipt } =
        groupedReconcileUndoReceiptSchema.parse(original?.value);

      // The pre-link writers sealed this dependency digest without the new
      // recorder ID on their decision. The very first writer had only the audit.
      const value = {
        ...receipt,
        afterDigest: await computeGroupedReconcileUndoDigest(ctx.db, {
          orderId: order.id,
          lumpIds: receipt.donors.map((donor) =>
            parseEntityId("purchase", donor.lumpId),
          ),
          expenseIds: receipt.donors.map((donor) =>
            parseEntityId("expense", donor.expenseId),
          ),
          allocationIds: receipt.donors.map((donor) => donor.allocationId),
          transactionIds: receipt.donors.map((donor) =>
            parseEntityId("financialTransaction", donor.transactionId),
          ),
          emailLinkIds: receipt.donors.flatMap((donor) => donor.emailLinkIds),
          redirectedEntityIds: receipt.donors.flatMap(
            (donor) => donor.redirectedEntityIds,
          ),
        }),
      };
      await withDecisionScopeRekey(() =>
        db
          .update(decision)
          .set({ value })
          .where(eq(decision.id, original!.id))
          .execute(),
      );
      if (kind === "legacy") {
        await db.delete(writeReceipt).where(eq(writeReceipt.id, receiptId));
        await db
          .update(auditLog)
          .set({
            changes: sql`${auditLog.changes} - 'mergeReceiptId' - 'mergedFrom'`,
          })
          .where(
            sql`${auditLog.changes} #>> '{mergeReceiptId,to}' = ${receiptId}`,
          );
      } else {
        await db
          .update(writeReceiptEntry)
          .set({
            after: sql`jsonb_set(${writeReceiptEntry.after}, '{value}', ${JSON.stringify(value)}::jsonb)`,
          })
          .where(
            and(
              eq(writeReceiptEntry.receiptId, receiptId),
              eq(writeReceiptEntry.tableName, "Decision"),
              sql`${writeReceiptEntry.pk}->>'id' = ${original!.id}`,
            ),
          );
        await db
          .update(purchase)
          .set({
            displayLabel: "Later order label",
            updatedAt: new Date(Date.now() + 5000),
          })
          .where(eq(purchase.id, order.id));
      }

      const input = { orderPurchaseId: order.id, reconcileId };
      expect(
        await undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, input),
      ).toMatchObject({ replayed: false, restoredAllocations: 2 });
      const expectedPurchases = before[0]!.map((row) =>
        kind === "historical shared" && row.id === order.id
          ? { ...row, displayLabel: "Later order label" }
          : row,
      );
      expect(await books()).toEqual([expectedPurchases, ...before.slice(1)]);
      const header = await readWriteReceiptHeader(ctx.db, receiptId);
      expect(header?.undoneAt instanceof Date).toBe(
        kind === "historical shared",
      );
      expect(
        await undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, input),
      ).toMatchObject({ replayed: true, restoredAllocations: 2 });
      await convergeFinanceDuplicatesPage(ctx.db);
      expect(await questions()).toEqual(["answered"]);
    },
  );

  it("refuses when the shared receipt is missing and leaves the fold in place", async () => {
    const { order, books } = await seed(40);
    await (
      await openCard(order.id)
    )();
    const reconcileId = (await readLiveDuplicateFold(ctx.db, order.shortcode))!;
    const receiptId = await auditReceiptId(order.id, reconcileId);
    const folded = await books();
    await getDb(ctx.db)
      .delete(writeReceipt)
      .where(eq(writeReceipt.id, receiptId));

    await expect(
      undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
        orderPurchaseId: order.id,
        reconcileId,
      }),
    ).rejects.toThrow(/receipt could not be verified/u);
    expect(await books()).toEqual(folded);
    expect(await readLiveDuplicateFold(ctx.db, order.shortcode)).toBe(
      reconcileId,
    );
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
