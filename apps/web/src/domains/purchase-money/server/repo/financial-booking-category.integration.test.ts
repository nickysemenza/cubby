import { financialBookingInput } from "@cubby/schemas/financial-booking";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { eq, and, isNull } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { updateSeedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { financialTransactionRepository } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { readPurchaseById } from "~/domains/purchase/server/repo/purchase";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase as purchaseTable,
  sourceOrderObservation,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";

import {
  bookFinancialTransaction,
  commitFinancialBooking,
  previewFinancialBooking,
} from "./financial-booking";
import {
  previewFinancialBookingCorrection,
  commitFinancialBookingCorrection,
} from "./financial-booking-correction";

// SQL-backed approval regressions: displayed defaults must not become overrides, and bank
// credits must not silently reuse original charges, discounts, or spent refunds.
describe("reviewed booking category and refund capacity", () => {
  const ctx = withTestDb();
  async function fixture() {
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Booking fixture dining",
      itemizationExpectation: "not_expected",
      productExpectation: "not_expected",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Booking fixture vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      defaultTrade: "other",
    });
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic booking member",
      kind: "member",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Booking fixture cash",
      identity: { kind: "cash" },
      ledgerPartyId: owner.output.id,
    });
    const transaction = async (amount: number) => {
      const saved = await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        kind: amount < 0 ? "refund" : "purchase",
        status: "posted",
        amount,
        postedDate: "2026-09-01",
        merchant: "Booking fixture vendor",
        sourceCategory: "Synthetic source dining",
      });
      // Legacy stored category evidence must not become a new ledger override.
      await updateSeedBankTransaction(ctx.db, saved.output.id, {
        spendingCategoryId: category.id,
      });
      return saved;
    };
    const line = async (
      cost: number,
      lineKind: "principal" | "discount" | "unclassified" = "principal",
      date = "2026-09-01",
    ) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: purchase.id,
        name: "Booking fixture line",
        cost: nullableWholeCentToMinor(cost),
        date,
        costType: "materials",
        trade: "other",
        lineKind,
        lineBasis: "item_line",
        economicRole: "vendor",
      });
    const book = async (amount: number) => {
      const source = await transaction(amount);
      const preview = await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: source.output.id,
          purchaseId: purchase.shortcode,
        }),
      );
      const result = await commitFinancialBooking(ctx.db, preview, ctx.actor);
      return { preview, result };
    };
    return { category, purchase, vendor, transaction, line, book, owner };
  }
  it("books an identified statement Vendor without creating confirmation feedback", async () => {
    const { vendor, transaction, book } = await fixture();
    await book(12);
    const source = await transaction(15);
    const preview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({ transactionId: source.output.id }),
    );
    expect(preview).toMatchObject({
      vendorId: vendor.shortcode,
      confirmsMerchant: false,
    });
    const sources = () =>
      getDb(ctx.db)
        .selectDistinct({ source: auditLog.writeSource })
        .from(auditLog)
        .where(eq(auditLog.writeSource, "bank_booking"));
    // The first charge joined a Purchase that was already there.
    expect(await sources()).toEqual([]);
    const result = await commitFinancialBooking(ctx.db, preview, ctx.actor);
    expect(result.purchaseId).toBeTruthy();
    expect(await sources()).toEqual([{ source: "bank_booking" }]);
    expect(
      await merchantVendorInferenceFor(ctx.db, "Booking fixture vendor"),
    ).toMatchObject({
      status: "suggested",
      candidates: [
        { vendorId: vendor.shortcode, supportingTransactionCount: 1 },
      ],
    });
  });

  // A purchaser override must identify a live member; household card authority
  // may allow an unknown individual but never a household override.
  it("defaults a bare Purchase to its live account member and rejects a household purchaser override", async () => {
    const { vendor, transaction, owner } = await fixture();
    const source = await transaction(17);
    const household = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic booking household",
      kind: "household",
    });
    await expect(
      previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: source.output.id,
          vendorId: vendor.shortcode,
          purchaserId: household.output.id,
        }),
      ),
    ).rejects.toThrow(/member/i);
    const preview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        vendorId: vendor.shortcode,
      }),
    );
    expect(preview.purchaserId).toBe(owner.output.id);
    const saved = await commitFinancialBooking(ctx.db, preview, ctx.actor);
    const [stored] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, saved.purchaseId))
      .limit(1);
    expect(stored?.purchaserOverrideId).toBe(owner.entityId);
  });

  it("refuses inconsistent booking dates and actions before accepting the unchanged review", async () => {
    const { vendor, transaction } = await fixture();
    const source = await transaction(17);
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        vendorId: vendor.shortcode,
      }),
    );
    expect(review.action).toBe("create_aggregate");
    await expect(
      commitFinancialBooking(
        ctx.db,
        { ...review, date: "2026-12-01" },
        ctx.actor,
      ),
    ).rejects.toThrow(/Booking changed after review/);
    await expect(
      commitFinancialBooking(
        ctx.db,
        { ...review, action: "link_existing" },
        ctx.actor,
      ),
    ).rejects.toThrow(/Booking changed after review/);
    const saved = await commitFinancialBooking(ctx.db, review, ctx.actor);
    expect(saved.expenseId).toBeTruthy();
    const [stored] = await getDb(ctx.db)
      .select({ date: purchaseTable.date })
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, saved.purchaseId));
    expect(stored?.date).toBe(review.date);
    await expect(
      commitFinancialBooking(ctx.db, review, ctx.actor),
    ).resolves.toEqual({ ...saved, replayed: true });
  });
  it("refuses replay when linked itemized spending no longer covers its settlement", async () => {
    const { purchase, transaction, line } = await fixture();
    const receipt = await line(25);
    const source = await transaction(25);
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        purchaseId: purchase.shortcode,
      }),
    );
    await commitFinancialBooking(ctx.db, review, ctx.actor);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: 100n },
      eq(expense.id, receipt.id),
    );
    await expect(
      commitFinancialBooking(ctx.db, review, ctx.actor),
    ).rejects.toThrow(/cover|capacity|spending/i);
  });
  it("refuses settlement while unresolved signed receipt lines could duplicate money", async () => {
    const { purchase, transaction, line } = await fixture();
    await line(-25, "unclassified");
    for (const amount of [-25, 25]) {
      const source = await transaction(amount);
      await expect(
        previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: source.output.id,
            purchaseId: purchase.shortcode,
          }),
        ),
      ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    }
    const stored = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, purchase.id));
    expect(stored).toHaveLength(1);
    expect(stored[0]?.cost).toBe(-2500n);
  });
  it("books displayed category defaults without materializing Purchase or Expense overrides", async () => {
    const { purchase, category, book } = await fixture();
    const { preview, result } = await book(25);
    expect(preview.categoryOverride).toBeNull();
    expect(preview.spendingCategoryId).toBe(category.shortcode);
    const [storedPurchase] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.id, purchase.id))
      .limit(1);
    expect(storedPurchase?.spendingCategoryId).toBeNull();
    if (!result.expenseId) throw new Error("Expected aggregate Expense");
    const [storedLine] = await getDb(ctx.db)
      .select({
        spendingCategoryId: expense.spendingCategoryId,
        cost: expenseCostDollarsSql(),
      })
      .from(expense)
      .where(eq(expense.shortcode, result.expenseId));
    expect(storedLine).toEqual({ spendingCategoryId: null, cost: 25 });
  });
  it("books unclassified spending and replays after a later classification edit", async () => {
    const { purchase, transaction } = await fixture();
    const source = await transaction(35);
    await updateSeedBankTransaction(ctx.db, source.output.id, {
      spendingCategoryId: null,
    });
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        purchaseId: purchase.shortcode,
      }),
    );
    expect(review.spendingCategoryId).toBeNull();
    const saved = await commitFinancialBooking(ctx.db, review, ctx.actor);
    const laterCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      { name: "Later reviewed classification" },
    );
    await updateSeedBankTransaction(ctx.db, source.output.id, {
      spendingCategoryId: laterCategory.id,
    });
    expect(await commitFinancialBooking(ctx.db, review, ctx.actor)).toEqual({
      ...saved,
      replayed: true,
    });
  });
  it("applies explicit category only to a new aggregate, including a new Purchase", async () => {
    const { category: sourceCategory, vendor, transaction } = await fixture();
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Explicit aggregate classification",
    });
    const source = await transaction(45);
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        vendorId: vendor.shortcode,
        spendingCategoryId: category.shortcode,
      }),
    );
    const saved = await commitFinancialBooking(ctx.db, review, ctx.actor);
    const savedExpenseId = saved.expenseId;
    if (!savedExpenseId) throw new Error("Expected aggregate Expense");
    const [storedPurchase] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, saved.purchaseId))
      .limit(1);
    const [storedLine] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.shortcode, savedExpenseId))
      .limit(1);
    expect(storedPurchase?.spendingCategoryId).toBeNull();
    expect(storedLine?.spendingCategoryId).toBe(category.id);
    const [storedSource] = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.shortcode, source.output.id))
      .limit(1);
    expect(storedSource?.spendingCategoryId).toBe(sourceCategory.id);
  });
  it("links itemized spending without overwriting differing classifications", async () => {
    const { category, purchase, line, transaction } = await fixture();
    const receiptLine = await line(25);
    const otherCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      { name: "Reviewed item classification" },
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { spendingCategoryId: otherCategory.id },
      eq(expense.id, receiptLine.id),
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { spendingCategoryId: otherCategory.id },
      eq(purchaseTable.id, purchase.id),
      ctx.actor,
    );
    const source = await transaction(25);
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        purchaseId: purchase.shortcode,
        spendingCategoryId: category.shortcode,
      }),
    );
    expect(review.action).toBe("link_existing");
    await commitFinancialBooking(ctx.db, review, ctx.actor);
    const [storedLine] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, receiptLine.id))
      .limit(1);
    const [storedPurchase] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.id, purchase.id))
      .limit(1);
    expect(storedLine?.spendingCategoryId).toBe(otherCategory.id);
    expect(storedPurchase?.spendingCategoryId).toBe(otherCategory.id);
  });
  it("reattaches reimbursement, preserves categories and money, and converts only unchanged bookings", async () => {
    const { category, vendor, purchase, transaction, line, owner } =
      await fixture();
    await line(120);
    const source = await transaction(-40);
    const booked = await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: source.output.id,
          vendorId: vendor.shortcode,
          spendingCategoryId: category.shortcode,
          economicRole: "reimbursement",
        }),
      ),
      ctx.actor,
    );
    const review = await previewFinancialBookingCorrection(ctx.db, {
      transactionId: source.output.id,
      action: { kind: "attach_reimbursement", purchaseId: purchase.shortcode },
    });
    expect(review.categoryName).toBeNull();
    await commitFinancialBookingCorrection(ctx.db, review, ctx.actor);
    const bookedExpenseId = booked.expenseId;
    if (!bookedExpenseId) throw new Error("Expected reimbursement Expense");
    const [storedLine] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.shortcode, bookedExpenseId))
      .limit(1);
    expect(storedLine?.purchaseId).toBe(purchase.id);
    expect(storedLine?.spendingCategoryId).toBe(category.id);
    expect(await readPurchaseById(ctx.db, purchase.id)).toMatchObject({
      expenseTotal: 80,
    });

    const recipient = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic correction recipient",
      kind: "guest",
    });
    const transferReview = async (amount: number) => {
      const source = await transaction(amount);
      const booking = await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: source.output.id,
            vendorId: vendor.shortcode,
            spendingCategoryId: category.shortcode,
            economicRole: "vendor",
          }),
        ),
        ctx.actor,
      );
      const expenseId = booking.expenseId;
      if (!expenseId) throw new Error("Expected generated booking Expense");
      const transfer = await createLedgerTransfer(
        ctx.db,
        buildEntity("ledgerTransfer", {
          fromPartyId: owner.output.id,
          toPartyId: recipient.output.id,
          amount,
          date: "2026-09-10",
        }),
        ctx.actor,
      );
      const review = await previewFinancialBookingCorrection(ctx.db, {
        transactionId: source.output.id,
        action: { kind: "convert_to_transfer", transferId: transfer.output.id },
      });
      return { source, expenseId, transfer, review };
    };
    const converted = await transferReview(20);
    await commitFinancialBookingCorrection(ctx.db, converted.review, ctx.actor);
    expect(
      await financialTransactionRepository.repository.get(
        kernelCtx(ctx),
        converted.source.output.id,
      ),
    ).toMatchObject({
      kind: "account_transfer",
      ledgerTransferId: converted.transfer.output.id,
      coverage: { booking: "not_applicable" },
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(expense)
          .where(eq(expense.shortcode, converted.expenseId))
          .limit(1)
      )[0],
    ).toMatchObject({ deletedAt: expect.any(Date) });

    const stale = await transferReview(25);
    await updateExpense(
      ctx.db,
      stale.expenseId,
      { notes: "Synthetic reviewed note change" },
      ctx.actor,
    );
    await expect(
      commitFinancialBookingCorrection(ctx.db, stale.review, ctx.actor),
    ).rejects.toThrow(/original booking was edited/);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(expense)
          .where(eq(expense.shortcode, stale.expenseId))
          .limit(1)
      )[0],
    ).toMatchObject({
      deletedAt: null,
      cost: 2500n,
      notes: "Synthetic reviewed note change",
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(financialTransaction)
          .where(eq(financialTransaction.id, stale.source.entityId))
          .limit(1)
      )[0],
    ).toMatchObject({ kind: "purchase", ledgerTransferId: null });
  });
  it("refuses first approval when the classification catalog changes after review", async () => {
    const { purchase, transaction } = await fixture();
    const source = await transaction(25);
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: source.output.id,
        purchaseId: purchase.shortcode,
      }),
    );
    await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "New classification available after review",
    });
    await expect(
      commitFinancialBooking(ctx.db, review, ctx.actor),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    const live = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, purchase.id), isNull(expense.deletedAt)),
      );
    expect(live).toEqual([]);
  });
  it("records a new vendor credit against an existing positive receipt", async () => {
    const { purchase, line, book } = await fixture();
    await line(120);
    const { preview, result } = await book(-40);
    expect(preview.action).toBe("create_aggregate");
    expect(result.expenseId).not.toBeNull();
    expect(await readPurchaseById(ctx.db, purchase.id)).toMatchObject({
      expenseTotal: 80,
    });
  });
  it("reuses an already itemized negative receipt once, then books the next refund", async () => {
    const { purchase, line, book } = await fixture();
    await line(120);
    await line(-10, "principal", "2026-09-02");
    const first = await book(-10);
    expect(first.preview.action).toBe("link_existing");
    expect(first.result.expenseId).toBeNull();
    const second = await book(-40);
    expect(second.preview.action).toBe("create_aggregate");
    expect(await readPurchaseById(ctx.db, purchase.id)).toMatchObject({
      expenseTotal: 70,
    });
  });
  it("does not reuse a receipt discount as a later vendor refund", async () => {
    const { purchase, line, book } = await fixture();
    await line(120);
    await line(-5, "discount");
    await book(115);
    const { preview } = await book(-5);
    expect(preview.action).toBe("create_aggregate");
    expect(await readPurchaseById(ctx.db, purchase.id)).toMatchObject({
      expenseTotal: 110,
    });
  });
});

// Agents booked reimbursements by hand-creating Expenses and setting
// FTX.purchaseId; finance.book_transaction runs the reviewed booking instead.
describe("finance.book_transaction", () => {
  const ctx = withTestDb();
  async function fixture() {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shared lodge",
      aliases: ["SYNTHETIC LODGE CO"],
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      defaultTrade: "other",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Synthetic lodge stay",
      cost: 10000n,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
    });
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic lodge payer",
      kind: "member",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic booking checking",
      identity: { kind: "cash" },
      ledgerPartyId: owner.output.id,
    });
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      purchaseId: purchase.shortcode,
      kind: "purchase",
      status: "posted",
      amount: 100,
      postedDate: "2026-09-01",
      merchant: "SYNTHETIC LODGE CO",
    });
    const income = async (
      merchant = "SYNTHETIC LODGE CO",
      rawDescription?: string,
    ) =>
      (
        await createRepoEntity(ctx, "financialTransaction", {
          accountId: account.output.id,
          kind: "income",
          status: "posted",
          amount: -40,
          postedDate: "2026-09-05",
          merchant,
          rawDescription,
        })
      ).output.id;
    return { vendor, purchase, income };
  }
  const reimbursements = (
    purchaseId: NonNullable<typeof expense.$inferSelect.purchaseId>,
  ) =>
    getDb(ctx.db)
      .select({
        cost: expenseCostDollarsSql(),
        economicRole: expense.economicRole,
        bookingTransactionCode: expense.bookingTransactionCode,
      })
      .from(expense)
      .where(eq(expense.purchaseId, purchaseId));

  it("previews, stores and replays the same reimbursement label", async () => {
    const { purchase, income } = await fixture();
    const transactionId = await income(
      "Synthetic wallet",
      'Robin Example "Synthetic lodge"',
    );
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId,
        purchaseId: purchase.shortcode,
        economicRole: "reimbursement",
      }),
    );
    expect(review.name).toBe("Robin Example — Synthetic lodge");
    const saved = await commitFinancialBooking(ctx.db, review, ctx.actor);
    const [line] = await getDb(ctx.db)
      .select({ name: expense.name })
      .from(expense)
      .where(eq(expense.bookingTransactionCode, transactionId));
    expect(line?.name).toBe(review.name);
    expect(await commitFinancialBooking(ctx.db, review, ctx.actor)).toEqual({
      ...saved,
      replayed: true,
    });
  });

  it("books posted income as a reimbursement into an existing Purchase over MCP", async () => {
    const { purchase, income } = await fixture();
    const transactionId = await income();
    await updateSeedBankTransaction(ctx.db, transactionId, {
      itemizationExpectation: "required",
    });
    const result = await callMcpTool(
      createMcpServer(),
      "finance",
      {
        action: "book_transaction",
        input: {
          transactionId,
          purchaseId: purchase.shortcode,
          economicRole: "reimbursement",
        },
      },
      kernelRequestContext(kernelCtx(ctx)),
    );
    expect(result.isError).not.toBe(true);
    expect(await reimbursements(purchase.id)).toContainEqual({
      cost: -40,
      economicRole: "reimbursement",
      bookingTransactionCode: transactionId,
    });
    const linked = await getDb(ctx.db)
      .select({ purchaseId: financialTransactionAllocation.purchaseId })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(eq(financialTransaction.shortcode, transactionId));
    expect(linked).toEqual([{ purchaseId: purchase.id }]);
    expect(await readPurchaseById(ctx.db, purchase.id)).toMatchObject({
      expenseTotal: 60,
      statedTotal: null,
      financialReconciliation: { status: "match", delta: 0 },
    });
    expect(
      await financialTransactionRepository.repository.get(
        kernelCtx(ctx),
        transactionId,
      ),
    ).toMatchObject({
      itemizationExpectation: "required",
      fieldResolutions: {
        itemizationExpectation: {
          mode: "allocated",
          storedValue: "required",
          value: "not_expected",
          fallbackValue: "not_expected",
          source: "reviewed reimbursement",
          sourceEntity: null,
          canReset: true,
        },
      },
    });
  });

  it("creates a lump Purchase for the merchant's Vendor when none is named", async () => {
    const { vendor, purchase, income } = await fixture();
    const transactionId = await income();
    const booked = await bookFinancialTransaction(
      ctx.db,
      financialBookingInput.parse({
        transactionId,
        economicRole: "reimbursement",
      }),
      ctx.actor,
    );
    expect(booked.purchaseId).not.toBe(purchase.shortcode);
    const [lump] = await getDb(ctx.db)
      .select({
        id: purchaseTable.id,
        vendorId: purchaseTable.vendorId,
        date: purchaseTable.date,
      })
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, booked.purchaseId));
    expect(lump).toMatchObject({ vendorId: vendor.id, date: "2026-09-05" });
    expect(await reimbursements(lump!.id)).toEqual([
      {
        cost: -40,
        economicRole: "reimbursement",
        bookingTransactionCode: transactionId,
      },
    ]);
    // An unknown merchant is refused rather than inventing a Vendor.
    await expect(
      bookFinancialTransaction(
        ctx.db,
        financialBookingInput.parse({
          transactionId: await income("SYNTHETIC UNKNOWN PAYER"),
          economicRole: "reimbursement",
        }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("SYNTHETIC UNKNOWN PAYER"),
    });
  });

  it("refuses income without the reimbursement role", async () => {
    const { purchase, income } = await fixture();
    await expect(
      bookFinancialTransaction(
        ctx.db,
        financialBookingInput.parse({
          transactionId: await income(),
          purchaseId: purchase.shortcode,
        }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Classify this incoming credit explicitly as a reimbursement before booking it.",
    });
  });

  it("links an unallocated charge to an itemized Purchase when bound order settlement allocates it first", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Bistro",
    });
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Diner",
      kind: "member",
    });
    const memberUuid = await resolveOrThrow(
      ctx.db,
      "ledgerParty",
      member.output.id,
    );
    const household = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Household Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: household.output.id,
    });
    const savedPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      defaultTrade: "other",
      statedTotal: 5000n,
      displayLabel: "Synthetic Bistro",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: savedPurchase.id,
      name: "Synthetic Entree",
      cost: 4200n,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: savedPurchase.id,
      name: "Synthetic Tip",
      cost: 800n,
      date: "2026-09-01",
      costType: "services",
      trade: "other",
      lineKind: "tip",
      lineBasis: "item_line",
      economicRole: "vendor",
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        orderKey: `${vendor.id}/receipt/synthetic-bistro-001`,
        purchaseId: savedPurchase.id,
        vendorId: vendor.id,
        ledgerPartyId: memberUuid,
        sourceKind: "vendor_export",
        sourceExternalKey: "synthetic:bistro-001",
        checksum: "a".repeat(64),
        contentFingerprint: "b".repeat(64),
        extraction: {
          status: "ready",
          candidate: {
            orderId: null,
            currency: "USD",
            merchant: "Synthetic Bistro",
            orderedAt: "2026-09-01",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Entree",
                amount: 42,
                costType: "services",
                lineKind: "principal",
              },
              {
                title: "Synthetic Tip",
                amount: 8,
                lineKind: "tip",
              },
            ],
            payments: [{ amount: 50, tender: "unknown" }],
          },
        },
        productBindings: [
          {
            lineIndex: 0,
            productId: null,
            stableLineId: "synthetic-line-0",
            createProduct: false,
          },
          {
            lineIndex: 1,
            productId: null,
            stableLineId: "synthetic-line-1",
            createProduct: false,
          },
        ],
      });
    const tx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      amount: 50,
      postedDate: "2026-09-03",
      merchant: "Synthetic Bistro",
      rawDescription: "Synthetic Bistro",
    });

    const preview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: tx.output.id,
        purchaseId: savedPurchase.shortcode,
      }),
    );
    expect(preview).toMatchObject({
      action: "link_existing",
      amount: 50,
      existingBookedAmount: 50,
    });

    const booked = await commitFinancialBooking(ctx.db, preview, ctx.actor);
    expect(booked).toMatchObject({
      purchaseId: savedPurchase.shortcode,
      expenseId: null,
      replayed: false,
    });

    const txUuid = await resolveOrThrow(
      ctx.db,
      "financialTransaction",
      tx.output.id,
    );
    const allocs = await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, txUuid),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(allocs).toHaveLength(1);
    expect(allocs[0]).toMatchObject({
      purchaseId: savedPurchase.id,
      amountMinor: 5000n,
    });
  });
});
