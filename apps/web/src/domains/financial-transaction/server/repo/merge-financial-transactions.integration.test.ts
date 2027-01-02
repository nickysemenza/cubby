import {
  type FinancialAccountId,
  type FinancialTransactionId,
  type FinancialTransactionShortcode,
  type PurchaseId,
  type PurchaseShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyScope } from "~/server/db/money-lock";
import {
  auditLog,
  entityIdentity,
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  entityMergeBlockers,
  executeEntity,
} from "~/server/entity-kernel/execute";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { updateFinancialTransaction } from "./financial-transaction";
import { previewFinancialTransactionMerge } from "./merge-financial-transactions";

describe("financialTransaction merge (entity.merge + entity_read.preview)", () => {
  const ctx = withTestDb();

  async function seedAcceptedSourceRecord(params: {
    id: string;
    importLabel: string;
    importFingerprint: string;
    identityScope: string;
    providerIdentity: string;
    accountId: FinancialAccountId;
    accountDescriptor: string;
    statementDate: string;
    amountDollars: number;
    rawDescription: string;
    factFingerprint: string;
    acceptedTransactionId: FinancialTransactionId;
  }) {
    await unwrapDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const txImport = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: params.importLabel,
      fingerprint: params.importFingerprint,
    });
    const strId = parseEntityId("sourceTransactionRecord", params.id);
    return insertWithShortcode(ctx.db, "sourceTransactionRecord", {
      id: strId,
      eventId: strId,
      source: "monarch",
      batchId: txImport.id,
      identityScope: params.identityScope,
      identityKind: "provider",
      providerIdentity: params.providerIdentity,
      accountId: params.accountId,
      accountDescriptor: params.accountDescriptor,
      statementDate: params.statementDate,
      amount: moneyToMinor(params.amountDollars),
      providerAmount: moneyToMinor(params.amountDollars),
      rawDescription: params.rawDescription,
      providerStatus: "posted",
      factFingerprint: params.factFingerprint,
      acceptedTransactionId: params.acceptedTransactionId,
    });
  }

  const kernelCtx = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  const mergeViaKernel = (
    keepId: FinancialTransactionShortcode,
    mergeIds: FinancialTransactionShortcode[],
  ) =>
    executeEntity(kernelCtx(), {
      action: "merge",
      entity: "financialTransaction",
      data: { keepId, mergeIds },
    });

  const previewViaMcp = async (
    keepId: FinancialTransactionShortcode,
    mergeIds: FinancialTransactionShortcode[],
  ) => {
    const entityKernel = kernelCtx();
    return callMcpTool(
      createMcpServer(),
      "entity_read",
      {
        action: "preview",
        input: {
          operation: {
            action: "merge",
            entity: "financialTransaction",
            data: { keepId, mergeIds },
          },
        },
      },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );
  };

  const mkAccount = async (name = "Synthetic Visa", ledgerPartyId?: string) =>
    createRepoEntity(ctx, "financialAccount", {
      name,
      ledgerPartyId,
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });

  const mkVendor = async (name: string) => {
    const vendorId = await findOrCreateVendor(ctx.db, name);
    return readVendorById(ctx.db, vendorId);
  };

  const mkPurchase = async (
    vendorName: string,
    date = "2026-08-10",
    orderId: string | null = null,
  ) => {
    const vendor = await mkVendor(vendorName);
    return createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date,
      orderId,
    });
  };

  const mkTx = async (
    accountId: string,
    overrides: Partial<{
      kind:
        | "purchase"
        | "refund"
        | "account_transfer"
        | "credit_card_payment"
        | "fee"
        | "interest"
        | "income"
        | "adjustment"
        | "other";
      status: "expected" | "observed" | "pending" | "posted" | "void";
      transactionDate: string | null;
      postedDate: string | null;
      amount: number;
      merchant: string | null;
      allocations: Array<{
        purchaseId: PurchaseShortcode;
        amount: number;
        confirmsMerchant?: boolean;
      }>;
    }> = {},
  ) =>
    createRepoEntity(ctx, "financialTransaction", {
      accountId,
      kind: overrides.kind ?? "purchase",
      status: overrides.status ?? "posted",
      transactionDate: overrides.transactionDate ?? "2026-08-10",
      postedDate:
        overrides.postedDate !== undefined
          ? overrides.postedDate
          : "2026-08-10",
      amount: overrides.amount ?? 42.5,
      merchant:
        overrides.merchant !== undefined
          ? overrides.merchant
          : "Synthetic Coffee",
      // Entering one payment twice by hand is refused.
      rawDescription: crypto.randomUUID(),
      allocations: overrides.allocations ?? [],
    });

  it("merges an unallocated copy, repoints STR + sets redirect + audits", async () => {
    const account = await mkAccount("Synthetic Card Unalloc");
    const keeper = await mkTx(account.output.id, {
      amount: 25,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
      merchant: null,
    });
    const copy = await mkTx(account.output.id, {
      amount: 25,
      transactionDate: "2026-08-12",
      postedDate: "2026-08-12",
      merchant: "Synthetic Bakery",
    });

    const bank = await mkVendor("Synthetic ATM Bank");
    await updateFinancialTransaction(
      ctx.db,
      copy.output.id,
      { merchantVendorId: bank.id },
      ctx.actor,
    );

    // Attach an accepted SourceTransactionRecord to the copy.
    const str = await seedAcceptedSourceRecord({
      id: "00000000-0000-4000-8000-000000000002",
      importLabel: "Synthetic Import",
      importFingerprint: "syn-import-1",
      identityScope: "monarch:syn-1",
      providerIdentity: "syn-tx-1",
      accountId: account.entityId,
      accountDescriptor: "Synthetic Card Unalloc",
      statementDate: "2026-08-12",
      amountDollars: 25,
      rawDescription: "Synthetic Bakery",
      factFingerprint: "syn-fp-unalloc-1",
      acceptedTransactionId: copy.entityId,
    });

    const mcpPreview = await previewViaMcp(keeper.output.id, [copy.output.id]);
    expect(mcpPreview.isError).not.toBe(true);
    expect(mcpPreview.structuredContent).toMatchObject({
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
      canProceed: true,
      blockers: [],
      plannedPurchaseFolds: [],
      repointedSourceRecords: 1,
      repointedTransfers: 0,
    });

    const result = await mergeViaKernel(keeper.output.id, [copy.output.id]);
    expect(result.mergeSummary).toMatchObject({
      keepId: keeper.output.id,
      deletedIds: [copy.output.id],
      merged: 1,
      foldedPurchases: [],
      repointedAllocations: 0,
      repointedSourceRecords: 1,
      repointedTransfers: 0,
    });

    // Copy is soft-deleted and redirected to keeper.
    const [copyRow] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, copy.entityId));
    expect(copyRow?.deletedAt).toBeInstanceOf(Date);

    const [identityRow] = await unwrapDb(ctx.db)
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, copy.entityId));
    expect(identityRow?.mergedIntoId).toBe(keeper.entityId);

    // STR repointed to keeper.
    const [strRow] = await unwrapDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, str.id));
    expect(strRow?.acceptedTransactionId).toBe(keeper.entityId);

    // Keeper enriched with missing merchant from copy.
    const [keeperRow] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, keeper.entityId));
    expect(keeperRow?.merchant).toBe("Synthetic Bakery");
    expect(keeperRow?.merchantVendorId).not.toBeNull();

    // Audit entries recorded for keeper and loser.
    const audits = await unwrapDb(ctx.db)
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, copy.entityId));
    expect(audits.length).toBeGreaterThan(0);
  });

  it("folds a copy's lump Purchase into the keeper's itemized Purchase so the itemized one survives funded once", async () => {
    const account = await mkAccount("Synthetic Card Fold");
    const itemizedPurchase = await mkPurchase(
      "Synthetic Roasters",
      "2026-08-10",
      "ORD-SYN-100",
    );
    const lumpPurchase = await mkPurchase("Synthetic Roasters", "2026-08-10");

    // Keeper has itemized lineBasis = "item_line" expenses totaling $30.
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: itemizedPurchase.entityId,
      name: "Synthetic Espresso Beans",
      date: "2026-08-10",
      cost: moneyToMinor(18),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: itemizedPurchase.entityId,
      name: "Synthetic Oat Milk",
      date: "2026-08-10",
      cost: moneyToMinor(12),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    const keeper = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: itemizedPurchase.output.id, amount: 30 }],
    });
    const copy = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: lumpPurchase.output.id, amount: 30 }],
    });

    // Copy has a replaceable bank-lump Expense on lumpPurchase.
    const lumpExpense = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: lumpPurchase.entityId,
      name: "Synthetic Roasters",
      date: "2026-08-10",
      cost: moneyToMinor(30),
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      bookingTransactionCode: copy.output.id,
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
    });
    expect(preview.canProceed).toBe(true);
    expect(preview.plannedPurchaseFolds).toEqual([
      {
        keepId: itemizedPurchase.output.id,
        mergeId: lumpPurchase.output.id,
      },
    ]);

    // Points on both sides cannot share one row, and the preview says so.
    const spend = (pointsUsed: number | null, ids: PurchaseId[]) =>
      unwrapDb(ctx.db)
        .update(purchase)
        .set({
          pointsAccountId: pointsUsed === null ? null : account.entityId,
          pointsUsed,
        })
        .where(inArray(purchase.id, ids));
    const both = [itemizedPurchase.entityId, lumpPurchase.entityId];
    await spend(5_000, both);
    const refused = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
    });
    expect(refused.canProceed).toBe(false);
    expect(refused.blockers.join()).toMatch(/points used/u);
    await spend(null, both);

    const result = await mergeViaKernel(keeper.output.id, [copy.output.id]);
    expect(result.mergeSummary).toMatchObject({
      keepId: keeper.output.id,
      deletedIds: [copy.output.id],
      merged: 1,
      foldedPurchases: [
        {
          keepId: itemizedPurchase.output.id,
          deletedId: lumpPurchase.output.id,
        },
      ],
    });

    // Itemized Purchase survives with its 2 itemized lines; bank lump is retired.
    const liveExpenses = await unwrapDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, itemizedPurchase.entityId),
          notDeleted(expense),
        ),
      );
    expect(liveExpenses).toHaveLength(2);
    expect(liveExpenses.reduce((sum, e) => sum + (e.cost ?? 0n), 0n)).toBe(
      moneyToMinor(30),
    );

    const [retiredLump] = await unwrapDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, lumpExpense.id));
    expect(retiredLump?.deletedAt).toBeInstanceOf(Date);

    // Itemized Purchase is funded ONCE, at $30, by the keeper transaction.
    const liveAllocs = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.purchaseId,
            itemizedPurchase.entityId,
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveAllocs).toHaveLength(1);
    expect(liveAllocs[0]?.transactionId).toBe(keeper.entityId);
    expect(liveAllocs[0]?.amountMinor).toBe(moneyToMinor(30));
  });

  it("counts a folded Purchase's points once when a second copy is on it", async () => {
    const account = await mkAccount("Synthetic Card Two Copies");
    const kept = await mkPurchase(
      "Synthetic Roasters",
      "2026-08-10",
      "ORD-SYN-200",
    );
    const copied = await mkPurchase("Synthetic Roasters", "2026-08-10");
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: kept.entityId,
      name: "Synthetic Espresso Beans",
      date: "2026-08-10",
      cost: moneyToMinor(30),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    await unwrapDb(ctx.db)
      .update(purchase)
      .set({ pointsAccountId: account.entityId, pointsUsed: 5_000 })
      .where(eq(purchase.id, copied.entityId));
    const charge = (purchaseId: PurchaseShortcode) =>
      mkTx(account.output.id, {
        amount: 30,
        allocations: [{ purchaseId, amount: 30 }],
      });
    const keeper = await charge(kept.output.id);
    const copies = [
      (await charge(copied.output.id)).output.id,
      (await charge(copied.output.id)).output.id,
    ];

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: copies,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.plannedPurchaseFolds).toEqual([
      { keepId: kept.output.id, mergeId: copied.output.id },
    ]);

    const result = await mergeViaKernel(keeper.output.id, copies);
    expect(result.mergeSummary).toMatchObject({
      merged: 2,
      foldedPurchases: [
        { keepId: kept.output.id, deletedId: copied.output.id },
      ],
    });
    const [survivor] = await unwrapDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, kept.entityId));
    expect(survivor).toMatchObject({
      pointsAccountId: account.entityId,
      pointsUsed: 5_000,
    });
  });

  it("refuses when both allocated Purchases are itemized", async () => {
    const account = await mkAccount("Synthetic Card BothItemized");
    const purchaseA = await mkPurchase("Synthetic Grocer", "2026-08-10");
    const purchaseB = await mkPurchase("Synthetic Grocer", "2026-08-10");

    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseA.entityId,
      name: "Synthetic Apples",
      date: "2026-08-10",
      cost: moneyToMinor(20),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseB.entityId,
      name: "Synthetic Oranges",
      date: "2026-08-10",
      cost: moneyToMinor(20),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    const keeper = await mkTx(account.output.id, {
      amount: 20,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 20 }],
    });
    const copy = await mkTx(account.output.id, {
      amount: 20,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 20 }],
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
    });
    expect(preview.canProceed).toBe(false);
    expect(preview.blockers[0]).toContain(purchaseA.output.id);
    expect(preview.blockers[0]).toContain(purchaseB.output.id);
    expect(preview.blockers[0]).toMatch(/itemized/i);

    await expect(
      mergeViaKernel(keeper.output.id, [copy.output.id]),
    ).rejects.toThrow(/itemized/i);
  });

  it("sum-dedupes when both transactions are allocated to the same Purchase", async () => {
    const account = await mkAccount("Synthetic Card SamePurchase");
    const sharedPurchase = await mkPurchase("Synthetic Market", "2026-08-10");

    const keeper = await mkTx(account.output.id, {
      amount: 19.99,
      allocations: [
        {
          purchaseId: sharedPurchase.output.id,
          amount: 19.99,
          confirmsMerchant: false,
        },
      ],
    });
    const copy = await mkTx(account.output.id, {
      amount: 19.99,
      allocations: [
        {
          purchaseId: sharedPurchase.output.id,
          amount: 19.99,
          confirmsMerchant: true,
        },
      ],
    });

    const result = await mergeViaKernel(keeper.output.id, [copy.output.id]);
    expect(result.mergeSummary).toMatchObject({
      keepId: keeper.output.id,
      deletedIds: [copy.output.id],
      merged: 1,
      foldedPurchases: [],
    });

    const liveAllocs = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.purchaseId,
            sharedPurchase.entityId,
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveAllocs).toHaveLength(1);
    expect(liveAllocs[0]?.transactionId).toBe(keeper.entityId);
    expect(liveAllocs[0]?.amountMinor).toBe(moneyToMinor(19.99));
    // Carried merchant confirmation from copy onto keeper.
    expect(liveAllocs[0]?.confirmsMerchant).toBe(true);
  });

  it("refuses when the shared Purchase's lines need both charges", async () => {
    const account = await mkAccount("Synthetic Card TwoTickets");
    const order = await mkPurchase(
      "Synthetic Airline",
      "2026-08-10",
      "SYN-PNR1",
    );
    for (const name of ["Synthetic Ticket A", "Synthetic Ticket B"]) {
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: order.entityId,
        name,
        date: "2026-08-10",
        cost: moneyToMinor(250),
        costType: "services",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      });
    }
    const first = await mkTx(account.output.id, {
      amount: 250,
      allocations: [{ purchaseId: order.output.id, amount: 250 }],
    });
    const second = await mkTx(account.output.id, {
      amount: 250,
      allocations: [{ purchaseId: order.output.id, amount: 250 }],
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: first.output.id,
      mergeIds: [second.output.id],
    });
    expect(preview.canProceed).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/Both charges look real/u);

    await expect(
      mergeViaKernel(first.output.id, [second.output.id]),
    ).rejects.toThrow(/Both charges look real/u);
    const live = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(live).toHaveLength(2);
  });

  it("allows deduping a copy when the Purchase already had a pre-existing shortfall", async () => {
    const account = await mkAccount("Synthetic Card Shortfall");
    const order = await mkPurchase(
      "Synthetic Hardware",
      "2026-08-12",
      "SYN-SHORT-1",
    );
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: order.entityId,
      name: "Synthetic Hardware Order",
      date: "2026-08-12",
      cost: moneyToMinor(100.01),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    // Existing funding is $99.08 + $0.92 = $100.00 (1¢ short of $100.01 lines).
    await mkTx(account.output.id, {
      amount: 99.08,
      allocations: [{ purchaseId: order.output.id, amount: 99.08 }],
    });
    const keeper = await mkTx(account.output.id, {
      amount: 0.92,
      allocations: [{ purchaseId: order.output.id, amount: 0.92 }],
    });
    const copy = await mkTx(account.output.id, {
      amount: 0.92,
      allocations: [{ purchaseId: order.output.id, amount: 0.92 }],
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
    });
    expect(preview.canProceed).toBe(true);
    expect(preview.blockers).toEqual([]);

    await mergeViaKernel(keeper.output.id, [copy.output.id]);

    const live = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(live).toHaveLength(2);
    expect(live.reduce((sum, row) => sum + row.amountMinor, 0n)).toBe(
      moneyToMinor(100),
    );
  });

  it("retires the copy's reimbursement lump when folding a duplicate negative inflow", async () => {
    const account = await mkAccount("Synthetic Cash Inflow");
    const keeperPurchase = await mkPurchase("Synthetic Peer", "2026-08-14");
    const copyPurchase = await mkPurchase("Synthetic Peer", "2026-08-14");
    const keeper = await mkTx(account.output.id, {
      amount: -500,
      kind: "refund",
      allocations: [{ purchaseId: keeperPurchase.output.id, amount: -500 }],
    });
    const copy = await mkTx(account.output.id, {
      amount: -500,
      kind: "refund",
      allocations: [{ purchaseId: copyPurchase.output.id, amount: -500 }],
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: keeperPurchase.entityId,
      name: "Synthetic Peer",
      date: "2026-08-14",
      cost: moneyToMinor(-500),
      costType: "services",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "reimbursement",
      bookingTransactionCode: keeper.output.id,
    });
    const copyLump = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: copyPurchase.entityId,
      name: "Synthetic Peer",
      date: "2026-08-14",
      cost: moneyToMinor(-500),
      costType: "services",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "reimbursement",
      bookingTransactionCode: copy.output.id,
    });

    await mergeViaKernel(keeper.output.id, [copy.output.id]);

    const liveLines = await unwrapDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, keeperPurchase.entityId),
          notDeleted(expense),
        ),
      );
    expect(liveLines).toHaveLength(1);
    expect(liveLines[0]?.cost).toBe(moneyToMinor(-500));

    const retiredCopyLump = await unwrapDb(ctx.db)
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, copyLump.id));
    expect(retiredCopyLump[0]?.deletedAt).toBeInstanceOf(Date);

    const liveAllocs = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.purchaseId,
            keeperPurchase.entityId,
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveAllocs).toHaveLength(1);
    expect(liveAllocs[0]?.amountMinor).toBe(moneyToMinor(-500));
  });

  it("retires a copy's own lump when folding it into a multi-charge order", async () => {
    const account = await mkAccount("Synthetic Card CopyLump");
    const order = await mkPurchase(
      "Synthetic Airline",
      "2026-08-10",
      "SYN-PNR2",
    );
    for (const name of ["Synthetic Ticket A", "Synthetic Ticket B"]) {
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: order.entityId,
        name,
        date: "2026-08-10",
        cost: moneyToMinor(250),
        costType: "services",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      });
    }
    await mkTx(account.output.id, {
      amount: 250,
      allocations: [{ purchaseId: order.output.id, amount: 250 }],
    });
    const second = await mkTx(account.output.id, {
      amount: 250,
      allocations: [{ purchaseId: order.output.id, amount: 250 }],
    });
    const lumpPurchase = await mkPurchase("Synthetic Airline", "2026-08-10");
    const copy = await mkTx(account.output.id, {
      amount: 250,
      allocations: [{ purchaseId: lumpPurchase.output.id, amount: 250 }],
    });
    const lump = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: lumpPurchase.entityId,
      name: "Synthetic Airline",
      date: "2026-08-10",
      cost: moneyToMinor(250),
      costType: "services",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      bookingTransactionCode: copy.output.id,
    });

    await mergeViaKernel(second.output.id, [copy.output.id]);

    const [retired] = await unwrapDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, lump.id));
    expect(retired?.deletedAt).toBeInstanceOf(Date);
    const lines = await unwrapDb(ctx.db)
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, order.entityId), notDeleted(expense)));
    const funding = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(lines.reduce((sum, e) => sum + (e.cost ?? 0n), 0n)).toBe(
      moneyToMinor(500),
    );
    expect(funding.reduce((sum, a) => sum + a.amountMinor, 0n)).toBe(
      moneyToMinor(500),
    );
  });

  it("refuses when allocated Purchases belong to different Vendors (and leaves rows untouched)", async () => {
    const account = await mkAccount("Synthetic Card DiffVendor");
    const purchaseA = await mkPurchase("Synthetic Vendor Alpha", "2026-08-10");
    const purchaseB = await mkPurchase("Synthetic Vendor Beta", "2026-08-10");

    const keeper = await mkTx(account.output.id, {
      amount: 50,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 50 }],
    });
    const copy = await mkTx(account.output.id, {
      amount: 50,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 50 }],
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
    });
    expect(preview.canProceed).toBe(false);
    expect(preview.blockers[0]).toContain(purchaseA.output.id);
    expect(preview.blockers[0]).toContain(purchaseB.output.id);
    expect(preview.blockers[0]).toMatch(/different vendors/i);

    await expect(
      mergeViaKernel(keeper.output.id, [copy.output.id]),
    ).rejects.toThrow(/different vendors/i);

    // Both transactions remain live.
    const liveTxs = await unwrapDb(ctx.db)
      .select({ id: financialTransaction.id })
      .from(financialTransaction)
      .where(
        and(
          eq(financialTransaction.id, copy.entityId),
          isNull(financialTransaction.deletedAt),
        ),
      );
    expect(liveTxs).toHaveLength(1);
  });

  it("refuses for different amount, different account, or date gap > 7 days", async () => {
    const accountA = await mkAccount("Synthetic Card A");
    const accountB = await mkAccount("Synthetic Card B");

    const keeper = await mkTx(accountA.output.id, {
      amount: 40,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
    });
    const diffAmount = await mkTx(accountA.output.id, {
      amount: 41,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
    });
    const diffAccount = await mkTx(accountB.output.id, {
      amount: 40,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
    });
    const tooFarApart = await mkTx(accountA.output.id, {
      amount: 40,
      transactionDate: "2026-08-20",
      postedDate: "2026-08-20",
    });

    await expect(
      mergeViaKernel(keeper.output.id, [diffAmount.output.id]),
    ).rejects.toThrow(/same account, movement amount, and kind/i);

    await expect(
      mergeViaKernel(keeper.output.id, [diffAccount.output.id]),
    ).rejects.toThrow(/same account, movement amount, and kind/i);

    await expect(
      mergeViaKernel(keeper.output.id, [tooFarApart.output.id]),
    ).rejects.toThrow(/10 days apart/i);
  });

  it("repoints LedgerTransfer evidence from copy to keeper and refuses conflicting transfers", async () => {
    const partyResA = await createLedgerParty(
      ctx.db,
      { name: "Synthetic Member A", kind: "member", notes: null },
      ctx.actor,
    );
    const partyResB = await createLedgerParty(
      ctx.db,
      { name: "Synthetic Member B", kind: "member", notes: null },
      ctx.actor,
    );
    const partyA = partyResA.entityId;
    const partyB = partyResB.entityId;

    const checkingA = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Checking A",
      identity: { kind: "cash" },
      ledgerPartyId: partyA,
    });
    const transfer1 = await insertWithShortcode(ctx.db, "ledgerTransfer", {
      fromPartyId: partyA,
      toPartyId: partyB,
      amount: moneyToMinor(100),
      date: "2026-08-10",
    });
    const transfer2 = await insertWithShortcode(ctx.db, "ledgerTransfer", {
      fromPartyId: partyA,
      toPartyId: partyB,
      amount: moneyToMinor(100),
      date: "2026-08-11",
    });

    const keeperRow = await seedBankTransaction(ctx.db, {
      accountId: checkingA.id,
      kind: "account_transfer",
      status: "posted",
      amount: moneyToMinor(100),
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
      ledgerTransferId: null,
    });
    const copyWithTransfer1 = await seedBankTransaction(ctx.db, {
      accountId: checkingA.id,
      kind: "account_transfer",
      status: "posted",
      amount: moneyToMinor(100),
      transactionDate: "2026-08-11",
      postedDate: "2026-08-11",
      ledgerTransferId: transfer1.id,
    });

    const keeperCode = parseShortcodeFor(
      "financialTransaction",
      keeperRow.shortcode,
    );
    const copyCode = parseShortcodeFor(
      "financialTransaction",
      copyWithTransfer1.shortcode,
    );

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeperCode,
      mergeIds: [copyCode],
    });
    expect(preview.canProceed).toBe(true);
    expect(preview.repointedTransfers).toBe(1);

    const result = await mergeViaKernel(keeperCode, [copyCode]);
    expect(result.mergeSummary).toMatchObject({
      keepId: keeperCode,
      deletedIds: [copyCode],
      merged: 1,
      repointedTransfers: 1,
    });

    const [updatedKeeper] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, keeperRow.id));
    expect(updatedKeeper?.ledgerTransferId).toBe(transfer1.id);

    const [deletedCopy] = await unwrapDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, copyWithTransfer1.id));
    expect(deletedCopy?.deletedAt).toBeInstanceOf(Date);
    expect(deletedCopy?.ledgerTransferId).toBeNull();

    // Now keeper evidences transfer1; merging another copy evidencing transfer2 must refuse.
    const conflictingCopy = await seedBankTransaction(ctx.db, {
      accountId: checkingA.id,
      kind: "account_transfer",
      status: "posted",
      amount: moneyToMinor(100),
      transactionDate: "2026-08-11",
      postedDate: "2026-08-11",
      ledgerTransferId: transfer2.id,
    });
    const conflictingCode = parseShortcodeFor(
      "financialTransaction",
      conflictingCopy.shortcode,
    );

    await expect(mergeViaKernel(keeperCode, [conflictingCode])).rejects.toThrow(
      /different ledger transfers/i,
    );
  });

  it("approves two copies on a bank-lump Purchase when the itemized survivor already has another payment (sequence 1)", async () => {
    const account = await mkAccount("Synthetic Card Seq1");
    const purchaseA = await mkPurchase(
      "Synthetic Outfitter",
      "2026-08-10",
      "ORD-SYN-SEQ1",
    );
    const purchaseB = await mkPurchase("Synthetic Outfitter", "2026-08-10");

    // Purchase A is itemized at $60 with points.
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseA.entityId,
      name: "Synthetic Jacket",
      date: "2026-08-10",
      cost: moneyToMinor(60),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    await unwrapDb(ctx.db)
      .update(purchase)
      .set({ pointsAccountId: account.entityId, pointsUsed: 4_000 })
      .where(eq(purchase.id, purchaseA.entityId));

    // Keeper ($30) + another payment outside the merge ($30) both fund A.
    const keeper = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 30 }],
    });
    await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 30 }],
    });

    // Two $30 copies sit on B, which has a single replaceable $60 bank-lump expense.
    const copy1 = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 30 }],
    });
    const copy2 = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 30 }],
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseB.entityId,
      name: "Synthetic Outfitter",
      date: "2026-08-10",
      cost: moneyToMinor(60),
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      bookingTransactionCode: copy1.output.id,
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy1.output.id, copy2.output.id],
    });
    expect(preview.canProceed).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.plannedPurchaseFolds).toEqual([
      { keepId: purchaseA.output.id, mergeId: purchaseB.output.id },
    ]);

    const result = await mergeViaKernel(keeper.output.id, [
      copy1.output.id,
      copy2.output.id,
    ]);
    expect(result.mergeSummary).toMatchObject({
      keepId: keeper.output.id,
      deletedIds: [copy1.output.id, copy2.output.id],
      merged: 2,
      foldedPurchases: [
        { keepId: purchaseA.output.id, deletedId: purchaseB.output.id },
      ],
      repointedAllocations: preview.repointedAllocations,
      repointedSourceRecords: preview.repointedSourceRecords,
      repointedExpenses: preview.repointedExpenses,
      repointedTransfers: preview.repointedTransfers,
    });
  });

  it("refuses a second copy removal when the itemized survivor needs that charge to match its lines (sequence 2)", async () => {
    const account = await mkAccount("Synthetic Card Seq2");
    const purchaseA = await mkPurchase(
      "Synthetic Airlines",
      "2026-08-10",
      "ORD-SYN-SEQ2",
    );
    const purchaseB = await mkPurchase("Synthetic Airlines", "2026-08-10");

    // A is itemized at $60 with only the $30 keeper.
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseA.entityId,
      name: "Synthetic Fare",
      date: "2026-08-10",
      cost: moneyToMinor(60),
      costType: "services",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    // B has points and no expenses.
    await unwrapDb(ctx.db)
      .update(purchase)
      .set({ pointsAccountId: account.entityId, pointsUsed: 5_000 })
      .where(eq(purchase.id, purchaseB.entityId));

    const keeper = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 30 }],
    });
    const copy1 = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 30 }],
    });
    const copy2 = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 30 }],
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy1.output.id, copy2.output.id],
    });
    expect(preview.canProceed).toBe(false);
    expect(preview.blockers.join(" ")).toMatch(/Both charges look real/u);

    await expect(
      mergeViaKernel(keeper.output.id, [copy1.output.id, copy2.output.id]),
    ).rejects.toThrow(/Both charges look real/u);
  });

  it("matches the writer when a later copy is split across the folded Purchase and the survivor (sequence 3)", async () => {
    const account = await mkAccount("Synthetic Card Seq3");
    const purchaseA = await mkPurchase(
      "Synthetic Books",
      "2026-08-10",
      "ORD-SYN-SEQ3",
    );
    const purchaseB = await mkPurchase("Synthetic Books", "2026-08-10");

    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseA.entityId,
      name: "Synthetic Novel",
      date: "2026-08-10",
      cost: moneyToMinor(30),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    const keeper = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 30 }],
    });
    const copy1 = await mkTx(account.output.id, {
      amount: 30,
      allocations: [{ purchaseId: purchaseB.output.id, amount: 30 }],
    });
    // copy2 is split across both the survivor (A) and the folded Purchase (B).
    const copy2 = await mkTx(account.output.id, {
      amount: 30,
      allocations: [
        { purchaseId: purchaseA.output.id, amount: 15 },
        { purchaseId: purchaseB.output.id, amount: 15 },
      ],
    });

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy1.output.id, copy2.output.id],
    });
    expect(preview.canProceed).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.plannedPurchaseFolds).toEqual([
      { keepId: purchaseA.output.id, mergeId: purchaseB.output.id },
    ]);

    const result = await mergeViaKernel(keeper.output.id, [
      copy1.output.id,
      copy2.output.id,
    ]);
    expect(result.mergeSummary).toMatchObject({
      keepId: keeper.output.id,
      deletedIds: [copy1.output.id, copy2.output.id],
      merged: 2,
      foldedPurchases: [
        { keepId: purchaseA.output.id, deletedId: purchaseB.output.id },
      ],
      repointedAllocations: preview.repointedAllocations,
      repointedSourceRecords: preview.repointedSourceRecords,
      repointedExpenses: preview.repointedExpenses,
      repointedTransfers: preview.repointedTransfers,
    });

    // Survivor A ends up funded once at $30 by the keeper.
    const liveAllocs = await unwrapDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, purchaseA.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveAllocs).toHaveLength(1);
    expect(liveAllocs[0]?.transactionId).toBe(keeper.entityId);
    expect(liveAllocs[0]?.amountMinor).toBe(moneyToMinor(30));
  });

  it("leaves no database trace (rows, updatedAt, or auditLog) after an approving or refusing preview", async () => {
    const account = await mkAccount("Synthetic Card NoTrace");
    const purchaseA = await mkPurchase(
      "Synthetic Roasters",
      "2026-08-10",
      "ORD-SYN-NOTRACE",
    );
    const purchaseB = await mkPurchase("Synthetic Roasters", "2026-08-10");

    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseA.entityId,
      name: "Synthetic Beans",
      date: "2026-08-10",
      cost: moneyToMinor(30),
      costType: "materials",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    await unwrapDb(ctx.db)
      .update(purchase)
      .set({ pointsAccountId: account.entityId, pointsUsed: 2_500 })
      .where(eq(purchase.id, purchaseB.entityId));

    const keeper = await mkTx(account.output.id, {
      amount: 30,
      merchant: null,
      allocations: [{ purchaseId: purchaseA.output.id, amount: 30 }],
    });
    const copy = await mkTx(account.output.id, {
      amount: 30,
      merchant: "Synthetic Roasters",
      allocations: [{ purchaseId: purchaseB.output.id, amount: 30 }],
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: purchaseB.entityId,
      name: "Synthetic Roasters",
      date: "2026-08-10",
      cost: moneyToMinor(30),
      costType: "materials",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      bookingTransactionCode: copy.output.id,
    });

    await seedAcceptedSourceRecord({
      id: "00000000-0000-4000-8000-000000000099",
      importLabel: "Synthetic Import NoTrace",
      importFingerprint: "syn-import-notrace",
      identityScope: "monarch:syn-notrace",
      providerIdentity: "syn-tx-notrace",
      accountId: account.entityId,
      accountDescriptor: "Synthetic Card NoTrace",
      statementDate: "2026-08-10",
      amountDollars: 30,
      rawDescription: "Synthetic Roasters",
      factFingerprint: "syn-fp-notrace-1",
      acceptedTransactionId: copy.entityId,
    });

    const snapshot = async () => {
      const db = unwrapDb(ctx.db);
      const [txs, purchases, expenses, allocs, strs, identities, audits] =
        await Promise.all([
          db
            .select()
            .from(financialTransaction)
            .orderBy(financialTransaction.id),
          db.select().from(purchase).orderBy(purchase.id),
          db.select().from(expense).orderBy(expense.id),
          db
            .select()
            .from(financialTransactionAllocation)
            .orderBy(financialTransactionAllocation.id),
          db
            .select()
            .from(sourceTransactionRecord)
            .orderBy(sourceTransactionRecord.id),
          db.select().from(entityIdentity).orderBy(entityIdentity.id),
          db.select().from(auditLog).orderBy(auditLog.id),
        ]);
      return { txs, purchases, expenses, allocs, strs, identities, audits };
    };

    const before = await snapshot();

    // Approving preview that folds Purchases, retires a lump, and repoints STR.
    const approved = await previewFinancialTransactionMerge(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [copy.output.id] },
      ctx.actor,
    );
    expect(approved).toEqual({
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
      canProceed: true,
      blockers: [],
      plannedPurchaseFolds: [
        { keepId: purchaseA.output.id, mergeId: purchaseB.output.id },
      ],
      repointedAllocations: 0,
      repointedSourceRecords: 1,
      repointedExpenses: 0,
      repointedTransfers: 0,
    });
    expect(await snapshot()).toEqual(before);

    // Refusing preview (self-merge) also leaves no trace.
    const refused = await previewFinancialTransactionMerge(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [keeper.output.id] },
      ctx.actor,
    );
    expect(refused.canProceed).toBe(false);
    expect(refused.blockers).toHaveLength(1);
    expect(await snapshot()).toEqual(before);

    // Kernel merge-preview blockers hook (entity.mergePreview) agrees and leaves no trace.
    expect(
      await entityMergeBlockers(kernelCtx(), "financialTransaction", {
        keepId: keeper.output.id,
        mergeIds: [copy.output.id],
      }),
    ).toEqual([]);
    expect(
      await entityMergeBlockers(kernelCtx(), "financialTransaction", {
        keepId: keeper.output.id,
        mergeIds: [keeper.output.id],
      }),
    ).toEqual(refused.blockers);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses a merge that only the commit-time order check rejects", async () => {
    const account = await mkAccount("Synthetic Card Commit Check");
    const kept = await mkPurchase("Synthetic Roasters");
    const folded = await mkPurchase("Synthetic Roasters");
    const other = await mkPurchase(
      "Synthetic Roasters",
      "2026-08-10",
      "ORD-SYN-300",
    );
    // A member said these two are different orders under one number. The kept
    // Purchase takes that number in the fold without such a decision.
    await withTransactionDatabase(ctx.db, (tx) =>
      appendDecisionFixtures(tx, ctx.actor, [
        {
          channel: "identity",
          kind: "distinct",
          subject: recordScopeKey("purchase", folded.entityId),
          field: recordScopeKey("purchase", other.entityId),
        },
      ]),
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { orderId: "ORD-SYN-300" },
      eq(purchase.id, folded.entityId),
      ctx.actor,
    );
    const charge = (purchaseId: PurchaseShortcode) =>
      mkTx(account.output.id, {
        amount: 30,
        allocations: [{ purchaseId, amount: 30 }],
      });
    const keeper = await charge(kept.output.id);
    const copy = await charge(folded.output.id);

    const preview = await previewFinancialTransactionMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [copy.output.id],
    });
    expect(preview.canProceed).toBe(false);
    const reason = /printed order ID already have a Purchase/u;
    expect(preview.blockers.join()).toMatch(reason);
    await expect(
      mergeViaKernel(keeper.output.id, [copy.output.id]),
    ).rejects.toThrow(reason);
  });

  it("throws instead of answering when called inside an open transaction", async () => {
    const account = await mkAccount("Synthetic Card UnexpectedError");
    const keeper = await mkTx(account.output.id, { amount: 25 });
    const copy = await mkTx(account.output.id, { amount: 25 });

    await expect(
      withMoneyScope(ctx.db, [`account:${account.entityId}`], (scopedDb) =>
        previewFinancialTransactionMerge(
          scopedDb,
          { keepId: keeper.output.id, mergeIds: [copy.output.id] },
          ctx.actor,
        ),
      ),
    ).rejects.toThrow("must open its own transaction");
  });

  it("refuses merges when the survivor would have both a ledger transfer and Purchase allocations or booked Expenses in either direction", async () => {
    const member = await createLedgerParty(
      ctx.db,
      { name: "Synthetic Merge Guard Member", kind: "member", notes: null },
      ctx.actor,
    );
    const checking = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Merge Guard Checking",
      ledgerPartyId: member.output.id,
      identity: { kind: "bank_account", accountType: "checking" },
    });
    const transfer = await insertWithShortcode(ctx.db, "ledgerTransfer", {
      fromPartyId: member.entityId,
      toPartyId: member.entityId,
      amount: moneyToMinor(70),
      date: "2026-08-10",
    });

    const mkTransferKindTx = (ledgerTransferId: typeof transfer.id | null) =>
      seedBankTransaction(ctx.db, {
        accountId: checking.entityId,
        kind: "account_transfer",
        status: "posted",
        amount: moneyToMinor(70),
        transactionDate: "2026-08-10",
        postedDate: "2026-08-10",
        ledgerTransferId,
      });

    // 1. Transfer-linked row + allocated row (both directions).
    const xferA = await mkTransferKindTx(transfer.id);
    const allocRow = await mkTransferKindTx(null);
    const pur = await mkPurchase("Synthetic Merge Guard Vendor", "2026-08-10");
    await unwrapDb(ctx.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: allocRow.id,
        purchaseId: pur.entityId,
        amountMinor: moneyToMinor(70),
        confirmsMerchant: false,
      });

    const xferACode = parseShortcodeFor(
      "financialTransaction",
      xferA.shortcode,
    );
    const allocCode = parseShortcodeFor(
      "financialTransaction",
      allocRow.shortcode,
    );

    for (const [keepId, mergeId] of [
      [xferACode, allocCode],
      [allocCode, xferACode],
    ] as const) {
      const preview = await previewFinancialTransactionMerge(ctx.db, {
        keepId,
        mergeIds: [mergeId],
      });
      expect(preview.canProceed).toBe(false);
      expect(preview.blockers.join()).toMatch(
        /evidence ledger transfer .* Purchase allocations or live booked Expenses/i,
      );
      await expect(mergeViaKernel(keepId, [mergeId])).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(
          /evidence ledger transfer .* Purchase allocations or live booked Expenses/i,
        ),
      });
    }

    // 2. Transfer-linked row + booked-Expense row (both directions).
    const bookedRow = await mkTransferKindTx(null);
    const bookedExp = await createRepoEntity(ctx, "expense", {
      name: "Synthetic Booked Merge Guard",
      cost: 70,
      date: "2026-08-10",
      trade: "other",
    });
    await unwrapDb(ctx.db)
      .update(expense)
      .set({ bookingTransactionCode: bookedRow.shortcode })
      .where(eq(expense.id, bookedExp.entityId));

    const bookedCode = parseShortcodeFor(
      "financialTransaction",
      bookedRow.shortcode,
    );

    for (const [keepId, mergeId] of [
      [xferACode, bookedCode],
      [bookedCode, xferACode],
    ] as const) {
      const preview = await previewFinancialTransactionMerge(ctx.db, {
        keepId,
        mergeIds: [mergeId],
      });
      expect(preview.canProceed).toBe(false);
      expect(preview.blockers.join()).toMatch(
        /evidence ledger transfer .* Purchase allocations or live booked Expenses/i,
      );
      await expect(mergeViaKernel(keepId, [mergeId])).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(
          /evidence ledger transfer .* Purchase allocations or live booked Expenses/i,
        ),
      });
    }
  });
});
