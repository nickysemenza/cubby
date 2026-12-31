import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, isNull } from "drizzle-orm";
import { createRepoEntity, createRepoIdentity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import {
  createPurchaseEventRecords,
  insertPurchaseEventRows,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import {
  foldPurchasePair,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  entityAttachment,
  externalSource,
  needsYouQuestion,
  orderMailEvent,
  purchase,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { undoWriteReceipt, withWriteReceipt } from "~/server/db/write-recorder";
import {
  installWriteRecorder,
  runRecordedMergeAndUndo,
} from "~/server/db/write-recorder-oracle.test-helper";

describe("write recorder spike: purchase and financial-transaction merges", () => {
  const ctx = withTestDb();

  beforeEach(async () => {
    await installWriteRecorder(ctx.db);
  });

  it("restores mergePurchases with orderId slot adoption, expenses, allocations, ShopOrder, attachments, and NeedsYou dismissal", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Purchase Store",
    });
    // Keeper has NULL orderId; loser carries orderId -> tests partial-unique slot vacate-before-fill on undo!
    const keeper = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-08-10",
      notes: "Keeper note",
    });
    const loser = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-08-10",
      orderId: "SYN-ORD-777",
      notes: "Loser note",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: keeper.output.id,
      name: "Synthetic keeper line",
      cost: 10,
      date: "2026-08-10",
      trade: "other",
      lineKind: "principal",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: loser.output.id,
      name: "Synthetic loser line",
      cost: 20,
      date: "2026-08-10",
      trade: "other",
      lineKind: "principal",
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Visa",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: world.party.id,
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: loser.entityId,
      kind: "purchase",
      status: "posted",
      amount: 20,
      transactionDate: "2026-08-10",
    });
    await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: world.party.id,
      shopOrderId: "synthetic-shop-777",
      source: "email",
      displayName: "Synthetic shop mirror",
      rawPayload: { retained: "source" },
      linkedPurchaseId: loser.entityId,
    });
    const img = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/loser-invoice.png",
      filename: "loser-invoice.png",
      contentType: "image/png",
      size: 120,
      status: "UPLOADED",
    });
    await getDb(ctx.db).insert(entityAttachment).values({
      entityKind: "purchase",
      entityId: loser.entityId,
      imageId: img.id,
      sortOrder: 0,
    });
    await getDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        dedupeKey: `synthetic:missing:${loser.entityId}`,
        kind: "duplicate_or_conflict",
        status: "open",
        urgency: "missing_fact",
        clusterKey: "synthetic-missing",
        prompt: "Synthetic question on loser",
        primaryEntity: "purchase",
        primaryEntityId: loser.entityId,
        primaryShortcode: loser.output.id,
        actions: [],
      });

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergePurchases(
        txDb,
        { keepId: keeper.output.id, mergeIds: [loser.output.id] },
        ctx.actor,
      ),
    );

    console.log(
      "[SPIKE:purchase-merge]",
      JSON.stringify({
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.diff.unexplained).toEqual([]);
  });

  it("restores foldPurchasePair (preparePurchasePairMerge + mergePurchases booking fold)", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Fold Market",
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Fold Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: world.party.id,
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    const [itemized, bankDup] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.entityId,
          date: "2026-09-10",
          statedTotal: 5000n,
          orderId: "FOLD-PAIR-1",
          notes: "Itemized side",
        },
        {
          vendorId: vendor.entityId,
          date: "2026-09-11",
          statedTotal: 5000n,
          notes: "Bank side",
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: itemized!.id,
        name: "Synthetic item A",
        cost: 3000n,
        date: "2026-09-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      },
      {
        purchaseId: itemized!.id,
        name: "Synthetic item B",
        cost: 2000n,
        date: "2026-09-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      },
      {
        purchaseId: bankDup!.id,
        name: "Synthetic bank lump",
        cost: 5000n,
        date: "2026-09-11",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
      },
    ]);
    await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: bankDup!.id,
      kind: "purchase",
      status: "posted",
      amount: 50,
      transactionDate: "2026-09-11",
    });

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      foldPurchasePair(txDb, {
        primary: {
          id: itemized!.id,
          shortcode: itemized!.shortcode,
          orderId: itemized!.orderId,
        },
        secondary: {
          id: bankDup!.id,
          shortcode: bankDup!.shortcode,
          orderId: bankDup!.orderId,
        },
        actor: ctx.actor,
      }),
    );

    console.log(
      "[SPIKE:foldPurchasePair]",
      JSON.stringify({
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.diff.unexplained).toEqual([]);
  });

  it("restores duplicate-order-identity sourceOrder merge (mergeDuplicateOrderSources)", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const notice = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-dup-notice",
      threadId: "synthetic-dup-thread",
      checksum: "a".repeat(64),
      receivedAt: new Date("2026-10-01T13:00:00Z"),
    });
    const receipt = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-dup-receipt",
      threadId: "synthetic-dup-thread",
      checksum: "b".repeat(64),
      receivedAt: new Date("2026-10-01T15:00:00Z"),
    });

    const dupVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Ride Merchant",
    });
    const firstImport = await memberImport(ctx.db, ctx.actor, {
      key: "dup-src-1",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "dup-src-1",
          vendorId: dupVendor.output.id,
          source: mailSource(notice),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "DUP-SRC-100",
              orderedAt: "2026-10-01T12:00:00Z",
              merchant: "Synthetic Ride Merchant",
              currency: "USD",
              printedGrandTotal: 12.5,
              lines: [
                {
                  title: "Synthetic fare",
                  amount: 10,
                  quantity: 1,
                  lineKind: "principal",
                },
                {
                  title: "Synthetic fee",
                  amount: 2.5,
                  quantity: 1,
                  lineKind: "fee",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "dup-src-2",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "dup-src-2",
          vendorId: dupVendor.output.id,
          distinctFromPurchases: [firstImport.committed.items[0]!.purchaseId!],
          source: mailSource(receipt),
          extraction: {
            status: "ready",
            candidate: {
              orderId: null,
              orderedAt: "2026-10-01T12:00:00Z",
              merchant: "Synthetic Ride Merchant",
              currency: "USD",
              printedGrandTotal: 12.5,
              lines: [
                {
                  title: "Synthetic fare",
                  amount: 10,
                  quantity: 1,
                  lineKind: "principal",
                },
                {
                  title: "Synthetic fee",
                  amount: 2.5,
                  quantity: 1,
                  lineKind: "fee",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });

    const live = await getDb(ctx.db)
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        orderId: purchase.orderId,
      })
      .from(purchase)
      .where(isNull(purchase.deletedAt));
    const survivor = live.find((p) => p.orderId !== null)!;
    const duplicate = live.find((p) => p.orderId === null)!;
    expect(survivor).toBeDefined();
    expect(duplicate).toBeDefined();

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergePurchases(
        txDb,
        {
          keepId: parseShortcodeFor("purchase", survivor.shortcode),
          mergeIds: [parseShortcodeFor("purchase", duplicate.shortcode)],
          sourceOrder: true,
        },
        ctx.actor,
      ),
    );

    console.log(
      "[SPIKE:duplicate-order-identity]",
      JSON.stringify({
        sourceOrderStatus: report.mergeResult.mergeSummary.sourceOrder?.status,
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.mergeResult.mergeSummary.sourceOrder?.status).toBe("applied");
    expect(report.diff.unexplained).toEqual([]);
  });

  it("restores split-payment convergence via convergeFinanceDuplicatesPage", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic split buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Split Wallet",
      identity: { kind: "cash" },
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Split Airline",
    });
    const date = "2026-10-01";
    const orderId = "SYNTHETIC-SPLIT-TICKETS";
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
      orderId,
      statedTotal: 8000n,
    });
    const checksum = "e".repeat(64);
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      mailboxId: "synthetic",
      messageId: "split-tickets",
      threadId: "split-tickets",
      sender: "orders@synthetic-airline.example",
      subject: "Two synthetic tickets",
      receivedAt: new Date("2026-10-01T12:00:00Z"),
      rawChecksum: checksum,
      content: {
        bodyText: "Two synthetic tickets",
        bodyHtml: null,
        snippet: null,
      },
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "placed",
        orderId,
        sourceKey: "synthetic-ticket-event",
      })
      .returning();
    await publishEmailLinkDecision(
      ctx.db,
      {
        eventId: event!.id,
        purchaseId: order.id,
        decision: "linked",
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic split statement",
      fingerprint: "synthetic-split-batch",
    });
    for (const name of ["First seat", "Second seat"]) {
      const bank = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-10-04",
        purchaserOverrideId: party.id,
        defaultTrade: "other",
      });
      const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        amount: 4000n,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-10-04",
        merchant: "Synthetic Split Airline",
        proofTier: "proven",
      });
      const strId = parseEntityId(
        "sourceTransactionRecord",
        crypto.randomUUID(),
      );
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id: strId,
        eventId: strId,
        source: "monarch",
        batchId: batch.id,
        identityScope: "monarch:split-seats",
        identityKind: "provider",
        providerIdentity: name,
        accountId: account.entityId,
        accountDescriptor: "Synthetic Split Wallet",
        statementDate: "2026-10-04",
        amount: 4000n,
        providerAmount: 4000n,
        rawDescription: "Synthetic Split Airline",
        providerStatus: "posted",
        factFingerprint: name,
        acceptedTransactionId: charge.id,
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: bank.id,
        amountMinor: 4000n,
        confirmsMerchant: true,
      });
      const line = {
        date,
        cost: 4000n,
        costType: "services",
        lineKind: "principal",
        economicRole: "vendor",
      } as const;
      await insertWithShortcode(ctx.db, "expense", {
        ...line,
        purchaseId: order.id,
        name,
        lineBasis: "item_line",
      });
      await insertWithShortcode(ctx.db, "expense", {
        ...line,
        purchaseId: bank.id,
        name: "Synthetic Split Airline",
        lineBasis: "allocation",
        trade: "other",
        bookingTransactionCode: charge.shortcode,
      });
    }

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      convergeFinanceDuplicatesPage(txDb, { maxQuestions: 0 }),
    );

    console.log(
      "[SPIKE:split-payment-convergence]",
      JSON.stringify({
        merged: report.mergeResult.merged,
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.mergeResult.merged).toBeGreaterThanOrEqual(1);
    expect(report.diff.unexplained).toEqual([]);
  });

  it("restores mergeTwinFinancialTransactions including distinct Decision propagation", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Twin Account",
      identity: { kind: "cash" },
    });
    const charge = (amount: bigint) =>
      insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-01-01",
        amount,
        merchant: "Synthetic Transit",
      });
    const keeper = await charge(2_000n);
    const copy = await charge(2_000n);
    const distinct = await charge(2_000n);
    const other = `financialTransaction:${distinct.id}`;
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        kind: "distinct",
        subject: `financialTransaction:${copy.id}`,
        slot: other,
        field: other,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergeTwinFinancialTransactions(txDb, keeper.id, copy.id, ctx.actor),
    );

    console.log(
      "[SPIKE:twin-ft-merge]",
      JSON.stringify({
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.diff.unexplained).toEqual([]);
    // Distinct decisions follow Entity.mergedIntoId redirects at read time rather than copying Decision rows.
    expect(report.entityKindCountDiff.financialTransaction).toEqual({
      before: 3,
      after: 2,
    });
  });

  it("restores mergeFinancialTransactionsCore with nested Purchase fold and LedgerTransfer partial-unique repoint", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Core Card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Synthetic Core Store");
    const vendorCode = parseShortcodeFor(
      "vendor",
      (
        await getDb(ctx.db)
          .select({ shortcode: purchase.shortcode })
          .from(purchase)
          .limit(0)
      ).length === -1
        ? ""
        : (
            await getDb(ctx.db).execute<{ shortcode: string }>(
              await import("drizzle-orm").then(
                ({ sql }) =>
                  sql`SELECT shortcode FROM "Vendor" WHERE id = ${vendorId}::uuid`,
              ),
            )
          ).rows[0]!.shortcode,
    );

    const itemized = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorCode,
      date: "2026-08-10",
      statedTotal: 30,
      orderId: "CORE-ORD-1",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: itemized.output.id,
      name: "Synthetic real item",
      cost: 30,
      date: "2026-08-10",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const bankOnly = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorCode,
      date: "2026-08-11",
      statedTotal: 30,
    });
    const keeperTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 3000n,
      merchant: "Synthetic Core Store",
    });
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 3000n,
      merchant: "Synthetic Core Store",
    });
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: bankOnly.entityId,
        name: "Synthetic bank lump",
        cost: 3000n,
        date: "2026-08-11",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        bookingTransactionCode: loserTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: itemized.entityId,
        transactionId: keeperTx.id,
        amountMinor: 3000n,
      },
      {
        purchaseId: bankOnly.entityId,
        transactionId: loserTx.id,
        amountMinor: 3000n,
      },
    ]);

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergeFinancialTransactionsCore(
        txDb,
        {
          keepId: parseShortcodeFor("financialTransaction", keeperTx.shortcode),
          mergeIds: [
            parseShortcodeFor("financialTransaction", loserTx.shortcode),
          ],
        },
        ctx.actor,
      ),
    );

    console.log(
      "[SPIKE:ft-core-nested-purchase-fold]",
      JSON.stringify({
        mergeSummary: report.mergeResult.mergeSummary,
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.mergeResult.mergeSummary.foldedPurchases).toHaveLength(1);
    expect(report.diff.unexplained).toEqual([]);
  });

  it("restores mergeFinancialTransactionsCore with LedgerTransfer partial-unique evidence repoint", async () => {
    const partyA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Sender Party",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const partyB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Receiver Party",
      kind: "member",
    });
    const accountA = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: partyA.shortcode,
      cardNumbers: [],
    });
    const transfer = await insertWithShortcode(ctx.db, "ledgerTransfer", {
      fromPartyId: partyA.id,
      toPartyId: partyB.id,
      amount: 5000n,
      date: "2026-08-10",
    });
    const keeperTx = await seedBankTransaction(ctx.db, {
      accountId: accountA.entityId,
      kind: "account_transfer",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 5000n,
      merchant: "Synthetic Transfer",
    });
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: accountA.entityId,
      kind: "account_transfer",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 5000n,
      merchant: "Synthetic Transfer",
      ledgerTransferId: transfer.id,
    });

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergeFinancialTransactionsCore(
        txDb,
        {
          keepId: parseShortcodeFor("financialTransaction", keeperTx.shortcode),
          mergeIds: [
            parseShortcodeFor("financialTransaction", loserTx.shortcode),
          ],
        },
        ctx.actor,
      ),
    );

    console.log(
      "[SPIKE:ft-core-ledger-transfer]",
      JSON.stringify({
        repointedTransfers: report.mergeResult.mergeSummary.repointedTransfers,
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.mergeResult.mergeSummary.repointedTransfers).toBe(1);
    expect(report.diff.unexplained).toEqual([]);
  });

  it("exposes post-commit FX snap escape on foreign-currency mergePurchases", async () => {
    // Seed a foreign-currency Purchase (`EUR`, estimated at 1.10 -> $110) and a bank-charge
    // duplicate Purchase settled at $115 USD. Merging moves the $115 posted allocation onto
    // the keeper, so `snapForeignPurchasesFxAfterCommit` fires AFTER commit and updates
    // `keeper.fxStatus` ('estimated' -> 'settled'), `fxRate` (1.10 -> 1.15), `statedTotal` (110 -> 115),
    // and its Expense cost OUTSIDE the write receipt!
    const { exchangeRate } = await import("~/server/db/schema");
    await getDb(ctx.db).insert(exchangeRate).values({
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rateDate: "2026-08-10",
      rate: 1.1,
      source: "frankfurter",
    });
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic FX Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: world.party.id,
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Euro Store",
    });
    const [keeper, loser] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.entityId,
          date: "2026-08-10",
          orderId: "EUR-ORD-1",
          statedTotal: 11000n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 10000,
          fxStatus: "estimated",
          fxRate: 1.1,
          fxRateDate: "2026-08-10",
        },
        {
          vendorId: vendor.entityId,
          date: "2026-08-11",
          statedTotal: 11500n,
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: keeper!.id,
        name: "Synthetic euro item",
        cost: 11000n,
        sourceCurrency: "EUR",
        sourceCostMinor: 10000,
        date: "2026-08-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
      },
    ]);
    await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: loser!.id,
      kind: "purchase",
      status: "posted",
      amount: 115,
      transactionDate: "2026-08-11",
    });

    // Run merge + commit -> post-commit FX snap fires OUTSIDE the receipt transaction!
    const { receiptId } = await withTransactionDatabase(ctx.db, (txDb) =>
      withWriteReceipt(txDb, () =>
        mergePurchases(
          txDb,
          {
            keepId: parseShortcodeFor("purchase", keeper!.shortcode),
            mergeIds: [parseShortcodeFor("purchase", loser!.shortcode)],
          },
          ctx.actor,
        ),
      ),
    );

    const [postCommitKeeper] = await getDb(ctx.db)
      .select({
        fxStatus: purchase.fxStatus,
        fxRate: purchase.fxRate,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, keeper!.id));

    let undoError: string | null = null;
    try {
      await withTransaction(ctx.db, (tx) => undoWriteReceipt(tx, receiptId));
    } catch (err) {
      undoError = err instanceof Error ? err.message : String(err);
    }

    console.log(
      "[SPIKE:fx-post-commit-escape]",
      JSON.stringify({
        postCommitKeeper: postCommitKeeper
          ? {
              fxStatus: postCommitKeeper.fxStatus,
              fxRate: postCommitKeeper.fxRate,
              statedTotal:
                postCommitKeeper.statedTotal === null
                  ? null
                  : Number(postCommitKeeper.statedTotal),
            }
          : null,
        undoError,
      }),
    );

    // Post-commit FX snap mutated the survivor Purchase + Expense outside the receipt,
    // which makes undo fail its after-image conflict check!
    expect(postCommitKeeper?.fxStatus).toBe("settled");
    expect(undoError).toContain("conflict");
  });
});
