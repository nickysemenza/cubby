import {
  parseEntityId,
  type FinancialAccountId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  transactionImport,
} from "~/server/db/schema";
import {
  keepSeparateDuplicates,
  mergeDuplicates,
} from "~/server/generic/duplicates/answer";
import { readLikelyDuplicatesList } from "~/server/generic/duplicates/read";
import {
  createDuplicateTypeRegistry,
  type AnyDuplicateTypeEntry,
} from "~/server/generic/duplicates/registry";
import {
  evaluateDuplicateIds,
  sweepDuplicateTypePage,
  sweepRegisteredDuplicatesPage,
  type DuplicateBudgetHitReport,
  type DuplicateSweepCursorState,
} from "~/server/generic/duplicates/runner";
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "~/server/generic/duplicates/storage";
import { runUndoMerge } from "~/server/generic/merge/operations/merge-undo.server";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { financialTransactionDuplicateType } from "./duplicates";

describe("Bank transaction Likely duplicates (Postgres integration)", () => {
  const ctx = withTestDb();

  async function createMemberAndAccount(name = "Synthetic Checking") {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Household Member",
      kind: "member",
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name,
      identity: { kind: "cash" },
    });
    return { party, account };
  }

  async function attachSourceRecord(input: {
    txId: Awaited<ReturnType<typeof insert<"financialTransaction">>>["id"];
    accountId: FinancialAccountId;
    source: string;
    date: string;
    amountMinor: bigint;
    description: string;
    providerTransactionId?: string | null;
    positioned?: boolean;
    batchKey: string;
  }) {
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: input.source, label: input.source })
      .onConflictDoNothing();
    const existing = await getDb(ctx.db)
      .select({ id: transactionImport.id })
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, `fp-${input.batchKey}`));
    const batchId =
      existing[0]?.id ??
      (
        await insert(ctx.db, "transactionImport", {
          source: input.source,
          label: `Synthetic ${input.source} ${input.batchKey}`,
          fingerprint: `fp-${input.batchKey}`,
        })
      ).id;

    const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
    await insert(ctx.db, "sourceTransactionRecord", {
      id,
      eventId: id,
      source: input.source,
      batchId,
      physicalImportId: input.positioned ? batchId : null,
      physicalPosition: input.positioned ? 1 : null,
      identityScope: `${input.source}:${input.accountId}`,
      identityKind: input.positioned ? "positioned" : "provider",
      providerIdentity: input.positioned
        ? null
        : (input.providerTransactionId ?? id),
      providerTransactionId: input.providerTransactionId ?? null,
      accountId: input.accountId,
      accountDescriptor: "Synthetic Card",
      statementDate: input.date,
      amount: input.amountMinor,
      providerAmount: input.amountMinor,
      rawDescription: input.description,
      providerStatus: "posted",
      factFingerprint: `${input.batchKey}:${id}`,
      acceptedTransactionId: input.txId,
    });
  }

  it("lists a real duplicate pair with all display facts, merges it with receipt, undoes it cleanly, and never relists it", async () => {
    const { party, account } = await createMemberAndAccount(
      "Synthetic Sapphire Card",
    );
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Harbor Bakery",
    });
    const pur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      date: "2026-05-10",
      orderId: "SYN-ORD-42",
      statedTotal: 2_450n,
    });

    const keepTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-10",
      transactionDate: "2026-05-10",
      amount: 2_450n,
      merchant: "Synthetic Harbor Bakery",
      rawDescription: "SYNTHETIC HARBOR BAKERY #12",
      proofTier: "proven",
    });
    const donorTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      postedDate: "2026-05-11",
      transactionDate: "2026-05-10",
      amount: 2_450n,
      merchant: "Synthetic Harbor Bakery",
      rawDescription: "APLPAY SYNTHETIC HARBOR BAKERY SEATTLE WA",
      proofTier: "member_pinned",
    });
    await getDb(ctx.db).insert(financialTransactionAllocation).values({
      transactionId: keepTx.id,
      purchaseId: pur.id,
      amountMinor: 2_450n,
      confirmsMerchant: true,
    });
    await attachSourceRecord({
      txId: keepTx.id,
      accountId: account.entityId,
      source: "monarch",
      date: "2026-05-10",
      amountMinor: 2_450n,
      description: "SYNTHETIC HARBOR BAKERY #12",
      providerTransactionId: "prov-1",
      batchKey: "batch-live-1",
    });
    await attachSourceRecord({
      txId: donorTx.id,
      accountId: account.entityId,
      source: "apple-card",
      date: "2026-05-11",
      amountMinor: 2_450n,
      description: "APLPAY SYNTHETIC HARBOR BAKERY SEATTLE WA",
      positioned: true,
      batchKey: "batch-csv-1",
    });

    const registry = createDuplicateTypeRegistry([
      financialTransactionDuplicateType,
    ]);
    const swept = await sweepDuplicateTypePage(
      ctx.db,
      financialTransactionDuplicateType,
    );
    expect(swept.opened).toBe(1);

    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    expect(listed.totalCount).toBe(1);
    expect(listed.possibleCount).toBe(0);
    const group = listed.groups[0]!;
    expect(group.entity).toBe("financialTransaction");
    expect(group.label).toBe("Bank transactions");
    expect(group.isMergeAvailable).toBe(true);
    expect(group.rows).toHaveLength(1);

    const row = group.rows[0]!;
    expect(row.rank).toBe("likely");
    expect(row.defaultKeepId).toBe(keepTx.shortcode);
    const keepMember = row.members.find((m) => m.id === keepTx.shortcode)!;
    const donorMember = row.members.find((m) => m.id === donorTx.shortcode)!;
    expect(keepMember.facts).toEqual([
      { key: "account", label: "Account", value: "Synthetic Sapphire Card" },
      { key: "date", label: "Date", value: "May 10, 2026" },
      { key: "amount", label: "Amount", value: "$24.50" },
      {
        key: "description",
        label: "Description",
        value: "SYNTHETIC HARBOR BAKERY #12",
      },
      { key: "status", label: "Status", value: "Posted" },
      {
        key: "linkedPurchase",
        label: "Purchase",
        value: "Synthetic Harbor Bakery (#SYN-ORD-42)",
      },
    ]);
    expect(donorMember.facts).toEqual([
      { key: "account", label: "Account", value: "Synthetic Sapphire Card" },
      { key: "date", label: "Date", value: "May 11, 2026" },
      { key: "amount", label: "Amount", value: "$24.50" },
      {
        key: "description",
        label: "Description",
        value: "APLPAY SYNTHETIC HARBOR BAKERY SEATTLE WA",
      },
      { key: "status", label: "Status", value: "Pending" },
      { key: "linkedPurchase", label: "Purchase", value: "None" },
    ]);

    // Merge via shared `mergeDuplicates`.
    const merged = await mergeDuplicates(
      ctx.db,
      registry,
      ctx.actor,
      party.id,
      { rows: [{ questionId: row.id, keepId: keepTx.shortcode }] },
    );
    expect(merged.skipped).toEqual([]);
    expect(merged.merged).toHaveLength(1);
    expect(merged.merged[0]!.survivor).toEqual({
      entity: "financialTransaction",
      id: keepTx.shortcode,
      label: "Synthetic Harbor Bakery",
    });

    const [donorAfterMerge] = await getDb(ctx.db)
      .select({ deletedAt: financialTransaction.deletedAt })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, donorTx.id));
    expect(donorAfterMerge!.deletedAt).not.toBeNull();

    const [questionAfterMerge] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, row.id));
    expect(questionAfterMerge!.status).toBe("answered");

    // Undo via generic `runUndoMerge`.
    const undone = await runUndoMerge(
      ctx.db,
      {
        entity: "financialTransaction",
        id: keepTx.shortcode,
        receiptId: merged.merged[0]!.receiptId,
      },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    const liveAfterUndo = await getDb(ctx.db)
      .select({
        id: financialTransaction.id,
        deletedAt: financialTransaction.deletedAt,
      })
      .from(financialTransaction)
      .where(inArray(financialTransaction.id, [keepTx.id, donorTx.id]));
    expect(liveAfterUndo).toHaveLength(2);
    expect(liveAfterUndo.every((r) => r.deletedAt === null)).toBe(true);

    // Re-sweep must NOT relist the undone pair.
    const resweep = await sweepDuplicateTypePage(
      ctx.db,
      financialTransactionDuplicateType,
    );
    expect(resweep.opened).toBe(0);
    expect(resweep.reopened).toBe(0);
    const listedAfterUndo = await readLikelyDuplicatesList(ctx.db, registry);
    expect(listedAfterUndo.totalCount).toBe(0);
    expect(listedAfterUndo.possibleCount).toBe(0);
  });

  it("does not rank two genuine same-day equal charges as likely, while placing weaker pairs in possible", async () => {
    const { account } = await createMemberAndAccount("Synthetic Transit Card");

    // Two genuine same-day equal charges from the same live feed (two subway taps).
    const tap1 = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-06-01",
      amount: 290n,
      merchant: "Synthetic Metro",
      proofTier: "proven",
    });
    const tap2 = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-06-01",
      amount: 290n,
      merchant: "Synthetic Metro",
      proofTier: "proven",
    });
    await attachSourceRecord({
      txId: tap1.id,
      accountId: account.entityId,
      source: "monarch",
      date: "2026-06-01",
      amountMinor: 290n,
      description: "SYNTHETIC METRO",
      providerTransactionId: "tap-prov-1",
      batchKey: "batch-tap-live",
    });
    await attachSourceRecord({
      txId: tap2.id,
      accountId: account.entityId,
      source: "monarch",
      date: "2026-06-01",
      amountMinor: 290n,
      description: "SYNTHETIC METRO",
      providerTransactionId: "tap-prov-2",
      batchKey: "batch-tap-live",
    });

    // Cross-snapshot 2-day posting lag pair -> possible (folded, not likely).
    const lag1 = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-06-05",
      amount: 4_100n,
      merchant: "Synthetic Roastery",
      proofTier: "proven",
    });
    const lag2 = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-06-07",
      amount: 4_100n,
      merchant: "Synthetic Roastery",
      proofTier: "proven",
    });
    await attachSourceRecord({
      txId: lag1.id,
      accountId: account.entityId,
      source: "monarch",
      date: "2026-06-05",
      amountMinor: 4_100n,
      description: "SYNTHETIC ROASTERY",
      providerTransactionId: "lag-prov-1",
      batchKey: "batch-lag-live",
    });
    await attachSourceRecord({
      txId: lag2.id,
      accountId: account.entityId,
      source: "apple-card",
      date: "2026-06-07",
      amountMinor: 4_100n,
      description: "SYNTHETIC ROASTERY",
      positioned: true,
      batchKey: "batch-lag-csv",
    });

    const registry = createDuplicateTypeRegistry([
      financialTransactionDuplicateType,
    ]);
    await sweepDuplicateTypePage(ctx.db, financialTransactionDuplicateType);
    const listed = await readLikelyDuplicatesList(ctx.db, registry);

    expect(listed.totalCount).toBe(0);
    expect(listed.possibleCount).toBe(1);
    const group = listed.groups[0]!;
    expect(group.rows).toHaveLength(0);
    expect(group.possibleRows).toHaveLength(1);
    expect(group.possibleRows[0]!.members.map((m) => m.id).sort()).toEqual(
      [lag1.shortcode, lag2.shortcode].sort(),
    );
  });

  it("keeps separate surviving a re-sweep and targeted re-evaluation", async () => {
    const { party, account } = await createMemberAndAccount();
    const txA = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-07-02",
      amount: 3_300n,
      merchant: "Synthetic Bookshop",
      proofTier: "proven",
    });
    const txB = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-07-02",
      amount: 3_300n,
      merchant: "Synthetic Bookshop",
      proofTier: "proven",
    });

    const registry = createDuplicateTypeRegistry([
      financialTransactionDuplicateType,
    ]);
    await sweepDuplicateTypePage(ctx.db, financialTransactionDuplicateType);
    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    expect(listed.totalCount).toBe(1);
    const row = listed.groups[0]!.rows[0]!;

    const kept = await keepSeparateDuplicates(
      ctx.db,
      registry,
      ctx.actor,
      party.id,
      { questionIds: [row.id] },
    );
    expect(kept.appliedIds).toEqual([row.id]);
    expect(kept.skipped).toEqual([]);

    const resweep = await sweepDuplicateTypePage(
      ctx.db,
      financialTransactionDuplicateType,
    );
    expect(resweep.opened).toBe(0);
    expect(resweep.reopened).toBe(0);

    const reeval = await evaluateDuplicateIds(
      ctx.db,
      registry,
      "financialTransaction",
      [txA.id, txB.id],
    );
    expect(reeval.opened).toBe(0);
    expect(reeval.reopened).toBe(0);
    expect((await readLikelyDuplicatesList(ctx.db, registry)).totalCount).toBe(
      0,
    );
  });

  it("enforces the open-row cap across paged sweeps and keeps automatic twin merges intact", async () => {
    const { account } = await createMemberAndAccount();

    // 4 manual duplicate pairs (never auto-merged) to test the cap.
    for (let i = 1; i <= 4; i += 1) {
      const base = {
        accountId: account.entityId,
        kind: "purchase" as const,
        status: "posted" as const,
        postedDate: `2026-08-0${i}`,
        amount: BigInt(1_000 + i * 100),
        merchant: `Synthetic Cap Shop ${i}`,
        proofTier: "proven" as const,
      };
      await insert(ctx.db, "financialTransaction", base);
      await insert(ctx.db, "financialTransaction", base);
    }

    // Legacy convergence no longer opens financeTwinDuplicate cards for these.
    const conv = await convergeFinanceDuplicatesPage(ctx.db);
    expect(conv.questionsOpened).toBe(0);

    const cappedType: AnyDuplicateTypeEntry = {
      ...financialTransactionDuplicateType,
      volumeBudget: 2,
    };
    const registry = createDuplicateTypeRegistry([cappedType]);
    const reports: DuplicateBudgetHitReport[] = [];
    let cursor: DuplicateSweepCursorState | null = null;
    let opened = 0;
    let pages = 0;
    do {
      const step = await sweepRegisteredDuplicatesPage(ctx.db, registry, {
        cursor,
        limit: 1,
        onBudgetHit: (report) => reports.push(report),
      });
      pages += 1;
      opened += step.page?.opened ?? 0;
      cursor = step.nextCursor;
    } while (cursor !== null && pages < 20);

    expect(pages).toBeGreaterThan(2);
    expect(opened).toBe(2);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      entity: "financialTransaction",
      volumeBudget: 2,
      openCount: 2,
    });

    const openRows = await getDb(ctx.db)
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          eq(needsYouQuestion.primaryEntity, "financialTransaction"),
          eq(needsYouQuestion.status, "open"),
        ),
      );
    expect(openRows).toHaveLength(2);

    // Existing automatic twin merge still merges an unallocated cross-snapshot twin.
    const autoA = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-01",
      amount: 7_700n,
      merchant: "Synthetic Auto Twin",
      proofTier: "proven",
    });
    const autoB = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-01",
      amount: 7_700n,
      merchant: "Synthetic Auto Twin",
      proofTier: "proven",
    });
    await attachSourceRecord({
      txId: autoA.id,
      accountId: account.entityId,
      source: "monarch",
      date: "2026-09-01",
      amountMinor: 7_700n,
      description: "SYNTHETIC AUTO TWIN",
      providerTransactionId: "auto-prov-1",
      batchKey: "batch-auto-live",
    });
    await attachSourceRecord({
      txId: autoB.id,
      accountId: account.entityId,
      source: "apple-card",
      date: "2026-09-01",
      amountMinor: 7_700n,
      description: "SYNTHETIC AUTO TWIN",
      positioned: true,
      batchKey: "batch-auto-csv",
    });

    const autoPass = await convergeFinanceDuplicatesPage(ctx.db);
    expect(autoPass.merged).toBe(1);
  });
});
