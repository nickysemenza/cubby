import { financialAmountRevisionPreview } from "@cubby/schemas/financial-booking";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
} from "@cubby/schemas/source-transaction-record";
import { and, eq, isNull } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { updateSeedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  sourceOrderObservation,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  commitFinancialAmountRevision,
  previewFinancialAmountRevision,
  undoFinancialAmountRevision,
} from "./financial-revision";

/** Synthetic tip postings only: one provider charge authorized low, posted with a tip. */
describe("pending→posted tip revision", () => {
  const ctx = withTestDb();
  let sequence = 0;

  async function fixture(options: {
    pending: number;
    posted: number;
    profile?: "restaurant" | "single_category" | "mixed_retail";
    lines: { cost: number; lineKind: "principal" | "tip" }[];
    receipt?: { total: number; tip: number };
    postedDescription?: string;
  }) {
    sequence += 1;
    const providerId = `synthetic-tip-${sequence}`;
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic Bistro ${sequence}`,
      spendingProfile: options.profile ?? "restaurant",
    });
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: `Synthetic diner ${sequence}`,
      kind: "member",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: `Synthetic tip card ${sequence}`,
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.output.id,
    });
    const tx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "pending",
      amount: options.pending,
      transactionDate: "2026-01-15",
      merchant: `Synthetic Bistro ${sequence}`,
    });
    const record = (
      providerStatus: "pending" | "posted",
      providerAmount: number,
      observedAt: string,
    ) => {
      const row: SourceTransactionRecordInput = {
        accountDescriptor: `Synthetic tip card ${sequence}`,
        statementDate: "2026-01-15",
        providerAmount,
        merchant: `Synthetic Bistro ${sequence}`,
        rawDescription:
          (providerStatus === "posted" && options.postedDescription) ||
          "SYNTHETIC BISTRO",
        sourceCategory: "Restaurants",
        providerStatus,
        providerNotes: null,
        providerTransactionId: providerId,
        providerAccountId: `synthetic-account-${sequence}`,
        providerData: {
          transaction: {
            id: providerId,
            account_id: `synthetic-account-${sequence}`,
          },
          account: { id: `synthetic-account-${sequence}` },
        },
      };
      return recordSourceTransactionRecords(
        ctx.db,
        recordSourceTransactionRecordsInput.parse({
          import: {
            source: "monarch",
            label: "Synthetic tip collection",
            fingerprint: `${providerId}-${providerStatus}`,
            dateKind: "transaction",
            rowCountDeclared: 1,
            notes: null,
            observedAt,
          },
          rows: [{ rowPosition: 1, ...row }],
        }),
        ctx.actor,
      );
    };
    await record("pending", -options.pending, "2026-01-15T00:00:00.000Z");
    const [owner] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.providerTransactionId, providerId))
      .limit(1);
    if (!owner) throw new Error("Synthetic pending occurrence missing");
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ accountId: account.entityId, acceptedTransactionId: tx.entityId })
      .where(eq(sourceTransactionRecord.id, owner.eventId));

    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-15",
      defaultTrade: "other",
      displayLabel: `Synthetic Bistro ${sequence}`,
    });
    for (const [index, line] of options.lines.entries())
      await createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: purchase.id,
        name:
          line.lineKind === "tip" ? "Synthetic tip" : `Synthetic dish ${index}`,
        cost: BigInt(Math.round(line.cost * 100)),
        date: "2026-01-15",
        costType: "services",
        trade: "other",
        lineKind: line.lineKind,
        lineBasis: "item_line",
        economicRole: "vendor",
      });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: tx.entityId,
      purchaseId: purchase.id,
      amountMinor: BigInt(Math.round(options.pending * 100)),
      confirmsMerchant: true,
    });
    if (options.receipt) {
      const memberUuid = await resolveOrThrow(
        ctx.db,
        "ledgerParty",
        member.output.id,
      );
      await getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          orderKey: `${vendor.id}/receipt/${providerId}`,
          purchaseId: purchase.id,
          vendorId: vendor.id,
          ledgerPartyId: memberUuid,
          sourceKind: "vendor_export",
          sourceExternalKey: `synthetic:${providerId}`,
          checksum: "c".repeat(64),
          contentFingerprint: "d".repeat(64),
          extraction: {
            status: "ready",
            candidate: {
              orderId: null,
              currency: "USD",
              merchant: `Synthetic Bistro ${sequence}`,
              orderedAt: "2026-01-15",
              printedGrandTotal: options.receipt.total,
              lines: [
                {
                  title: "Synthetic dish 0",
                  amount: options.receipt.total - options.receipt.tip,
                  costType: "services",
                  lineKind: "principal",
                },
                {
                  title: "Synthetic tip",
                  amount: options.receipt.tip,
                  lineKind: "tip",
                },
              ],
              payments: [{ amount: options.receipt.total, tender: "unknown" }],
            },
          },
          productBindings: [],
        });
    }
    await record("posted", -options.posted, "2026-01-17T00:00:00.000Z");

    const read = async () => {
      const [charge] = await getDb(ctx.db)
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, tx.entityId));
      const allocations = await getDb(ctx.db)
        .select({ amountMinor: financialTransactionAllocation.amountMinor })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, tx.entityId),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        );
      const lines = await getDb(ctx.db)
        .select()
        .from(expense)
        .where(
          and(eq(expense.purchaseId, purchase.id), isNull(expense.deletedAt)),
        );
      const [occurrence] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.id, owner.eventId));
      return { charge: charge!, allocations, lines, occurrence: occurrence! };
    };
    return { code: tx.output.id, purchase, read };
  }

  it("revises an itemized tip, replays, and undoes back to review", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      lines: [
        { cost: 40, lineKind: "principal" },
        { cost: 8, lineKind: "tip" },
      ],
    });
    const before = await read();
    expect(before.occurrence.reviewState).toBe("revision_order_unknown");

    const preview = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });
    expect(preview).toMatchObject({
      originalAmount: 40,
      revisedAmount: 48,
      delta: 8,
      tipLine: "existing",
      evidence: { kind: "tip_lines", tipAmount: 8 },
    });

    const revised = await commitFinancialAmountRevision(
      ctx.db,
      preview,
      ctx.actor,
    );
    expect(revised).toMatchObject({
      revisedAmount: 48,
      tipExpenseId: null,
      replayed: false,
    });
    const after = await read();
    expect(after.charge.amount).toBe(4800n);
    expect(after.allocations).toEqual([{ amountMinor: 4800n }]);
    expect(after.lines).toHaveLength(2);
    expect(after.occurrence).toMatchObject({ reviewState: "ready" });
    expect(after.occurrence.currentObservationId).not.toBeNull();

    await expect(
      commitFinancialAmountRevision(ctx.db, preview, ctx.actor),
    ).resolves.toMatchObject({
      revision: revised.revision,
      replayed: true,
    });

    const undone = await undoFinancialAmountRevision(
      ctx.db,
      { transactionId: code, revision: revised.revision },
      ctx.actor,
    );
    expect(undone).toMatchObject({
      restoredAmount: 40,
      retiredExpenseIds: [],
      replayed: false,
    });
    const restored = await read();
    expect(restored.charge.amount).toBe(4000n);
    expect(restored.charge.status).toBe(before.charge.status);
    expect(restored.allocations).toEqual([{ amountMinor: 4000n }]);
    expect(restored.occurrence).toMatchObject({
      reviewState: "revision_order_unknown",
      currentObservationId: before.occurrence.currentObservationId,
    });
    await expect(
      undoFinancialAmountRevision(
        ctx.db,
        { transactionId: code, revision: revised.revision },
        ctx.actor,
      ),
    ).resolves.toMatchObject({ replayed: true });
  });

  it("adds a receipt's tip to a single-category ride", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      profile: "single_category",
      lines: [{ cost: 40, lineKind: "principal" }],
      receipt: { total: 48, tip: 8 },
    });
    const preview = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });
    await commitFinancialAmountRevision(ctx.db, preview, ctx.actor);
    const after = await read();
    expect(after.allocations).toEqual([{ amountMinor: 4800n }]);
    expect(
      after.lines.map(({ lineKind, cost }) => ({ lineKind, cost })),
    ).toEqual(
      expect.arrayContaining([
        { lineKind: "principal", cost: 4000n },
        { lineKind: "tip", cost: 800n },
      ]),
    );
  });

  it("refuses a hold exported as posted as proof of the tip", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      profile: "single_category",
      postedDescription: "UBER * PENDING SYNTHETIC CITY",
      lines: [{ cost: 40, lineKind: "principal" }],
      receipt: { total: 48, tip: 8 },
    });
    await expect(
      previewFinancialAmountRevision(ctx.db, { transactionId: code }),
    ).rejects.toThrow(/authorization hold/);
    expect((await read()).charge.amount).toBe(4000n);
  });

  it("preserves a renamed receipt tip when Undo would retire it", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      lines: [{ cost: 40, lineKind: "principal" }],
      receipt: { total: 48, tip: 8 },
    });
    const preview = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });
    const revised = await commitFinancialAmountRevision(
      ctx.db,
      preview,
      ctx.actor,
    );
    const tip = (await read()).lines.find((row) => row.lineKind === "tip")!;
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", tip.shortcode),
      { name: "Reviewed gratuity" },
      ctx.actor,
    );
    await expect(
      undoFinancialAmountRevision(
        ctx.db,
        { transactionId: code, revision: revised.revision },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the revision/);
    expect(
      (await read()).lines.find((row) => row.lineKind === "tip")?.shortcode,
    ).toBe(tip.shortcode);
  });

  it("adds the receipt's tip line and retires it on Undo", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      lines: [{ cost: 40, lineKind: "principal" }],
      receipt: { total: 48, tip: 8 },
    });
    const preview = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });
    expect(preview).toMatchObject({
      tipLine: "create",
      evidence: { kind: "receipt", tipAmount: 8, printedGrandTotal: 48 },
    });
    const revised = await commitFinancialAmountRevision(
      ctx.db,
      preview,
      ctx.actor,
    );
    expect(revised.tipExpenseId).not.toBeNull();
    const after = await read();
    expect(after.charge.amount).toBe(4800n);
    expect(after.allocations).toEqual([{ amountMinor: 4800n }]);
    expect(
      after.lines
        .filter((line) => line.lineKind === "tip")
        .map((line) => line.cost),
    ).toEqual([800n]);
    expect(
      after.lines
        .filter((line) => line.lineKind === "principal")
        .map((line) => line.cost),
    ).toEqual([4000n]);

    const undone = await undoFinancialAmountRevision(
      ctx.db,
      { transactionId: code, revision: revised.revision },
      ctx.actor,
    );
    expect(undone.retiredExpenseIds).toEqual([revised.tipExpenseId]);
    const restored = await read();
    expect(restored.lines.map((line) => line.lineKind)).toEqual(["principal"]);
    expect(restored.allocations).toEqual([{ amountMinor: 4000n }]);
  });

  it("serializes concurrent commits of one review into one write and one replay", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      lines: [{ cost: 40, lineKind: "principal" }],
      receipt: { total: 48, tip: 8 },
    });
    const preview = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });
    const results = await Promise.all([
      commitFinancialAmountRevision(ctx.db, preview, ctx.actor),
      commitFinancialAmountRevision(ctx.db, preview, ctx.actor),
    ]);
    expect(results.filter((result) => result.replayed)).toHaveLength(1);
    const after = await read();
    expect(after.charge.amount).toBe(4800n);
    expect(after.lines.filter((line) => line.lineKind === "tip")).toHaveLength(
      1,
    );
  });

  it("refuses an increase one cent above 35% and an ineligible Vendor", async () => {
    const over = await fixture({
      pending: 40,
      posted: 54.01,
      lines: [
        { cost: 40, lineKind: "principal" },
        { cost: 14.01, lineKind: "tip" },
      ],
    });
    await expect(
      previewFinancialAmountRevision(ctx.db, { transactionId: over.code }),
    ).rejects.toThrow(/35%/);
    const retail = await fixture({
      pending: 40,
      posted: 48,
      profile: "mixed_retail",
      lines: [
        { cost: 40, lineKind: "principal" },
        { cost: 8, lineKind: "tip" },
      ],
    });
    await expect(
      previewFinancialAmountRevision(ctx.db, { transactionId: retail.code }),
    ).rejects.toThrow(/restaurant, coffee shop or single-category/);
    expect((await retail.read()).charge.amount).toBe(4000n);
  });

  it("refuses a stale review and an Undo after a later edit", async () => {
    const { code, read } = await fixture({
      pending: 40,
      posted: 48,
      lines: [
        { cost: 40, lineKind: "principal" },
        { cost: 8, lineKind: "tip" },
      ],
    });
    const preview = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });
    await expect(
      commitFinancialAmountRevision(
        ctx.db,
        financialAmountRevisionPreview.parse({ ...preview, delta: 9 }),
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after review/);
    // A concurrent out-of-band edit to the charge also invalidates the review.
    await updateSeedBankTransaction(ctx.db, code, { postedDate: "2026-01-16" });
    await expect(
      commitFinancialAmountRevision(ctx.db, preview, ctx.actor),
    ).rejects.toThrow(/changed after review/);
    expect((await read()).charge.amount).toBe(4000n);
    const fresh = await previewFinancialAmountRevision(ctx.db, {
      transactionId: code,
    });

    const revised = await commitFinancialAmountRevision(
      ctx.db,
      fresh,
      ctx.actor,
    );
    const tip = (await read()).lines.find((line) => line.lineKind === "tip")!;
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", tip.shortcode),
      { cost: 7.5 },
      ctx.actor,
    );
    await expect(
      undoFinancialAmountRevision(
        ctx.db,
        { transactionId: code, revision: revised.revision },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the revision/);
    expect((await read()).charge.amount).toBe(4800n);
  });
});
