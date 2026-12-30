import type { ExpenseId } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, inArray, sql } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import {
  loadExpenseAllocations,
  loadExpenseAllocationsLive,
  loadExpenseBeneficiaryPortions,
} from "~/domains/household-contribution/server/repo/allocation";
import {
  checkDirtyExpenseContributions,
  refreshExpenseContributions,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { updateProductCategory } from "~/domains/product-category/server/repo/product-category";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { prepareDeletedPurchaseReimport } from "~/domains/purchase-money/server/repo/deleted-purchase-reimport";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import { commitOrderEvidence } from "~/domains/purchase-money/server/repo/order-purchase-settlement";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  email,
  expense,
  expenseReadSnapshot,
  financialAccount,
  importSourceClaim,
  importSourceOrder,
  orderMailEvent,
  productCategory,
  project,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  publishRebuiltValues,
  publishSnapshotPage,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { fixtureComputes } from "~/server/testing/derived-refresh";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

const DATE = "2026-06-20";

type ObservedRefresh = {
  beneficiaryIds: string[];
  contributionIds: string[];
  broad: string[];
};

function makeObservedComputes(): {
  computes: DerivedComputes;
  beneficiaryIds: Set<string>;
  contributionIds: Set<string>;
} {
  const beneficiaryIds = new Set<string>();
  const contributionIds = new Set<string>();
  const baseBeneficiaries = fixtureComputes["expense.beneficiaries"]!;
  const baseContributions = fixtureComputes["expense.contributions"]!;
  if (isDerivedSink(baseBeneficiaries) || !isDerivedSink(baseContributions)) {
    throw new Error("Unexpected expense derived compute shapes");
  }
  const computes: DerivedComputes = {
    ...fixtureComputes,
    "expense.beneficiaries": Object.assign(
      async (db: Database, ids: readonly string[]) => {
        for (const id of ids) beneficiaryIds.add(id);
        return baseBeneficiaries(db, ids);
      },
      { preparationBatchSize: baseBeneficiaries.preparationBatchSize },
    ),
    "expense.contributions": {
      ...baseContributions,
      prepare: async (db, ids) => {
        for (const id of ids) contributionIds.add(id);
        return baseContributions.prepare(db, ids);
      },
    },
  };
  return { computes, beneficiaryIds, contributionIds };
}

async function drainObserved(db: Database): Promise<ObservedRefresh> {
  const { computes, beneficiaryIds, contributionIds } = makeObservedComputes();
  const broad = new Set<string>();
  for (let batch = 0; batch < 20; batch++) {
    const outcome = await drainDerivedWrites(db, computes);
    if (outcome.failure) {
      throw outcome.failure instanceof Error
        ? outcome.failure
        : new Error("Derived write drain failed", { cause: outcome.failure });
    }
    for (const target of outcome.broad) broad.add(target);
    if (!outcome.more) {
      return {
        beneficiaryIds: [...beneficiaryIds].sort(),
        contributionIds: [...contributionIds].sort(),
        broad: [...broad].sort(),
      };
    }
  }
  throw new Error("Captured derived writes exceeded 20 drains");
}

async function readStoredContributionsRaw(
  db: Database,
  expenseIds: readonly ExpenseId[],
) {
  const result = await unwrapDb(db).execute<{
    expenseId: string;
    role: string;
    allocationKey: string;
    purchaseId: string | null;
    projectId: string | null;
    ledgerPartyId: string | null;
    partyDeleted: boolean;
    basis: string;
    weight: string;
    amountCents: string;
  }>(sql`
    SELECT
      "expenseId"::text AS "expenseId",
      role,
      "allocationKey",
      "purchaseId"::text AS "purchaseId",
      "projectId"::text AS "projectId",
      "ledgerPartyId"::text AS "ledgerPartyId",
      "partyDeleted",
      basis,
      weight::text AS weight,
      "amountCents"::text AS "amountCents"
    FROM "ExpenseContribution"
    WHERE "expenseId" = ANY(${uuidArrayParam(expenseIds)})
    ORDER BY "expenseId", role, "allocationKey"
  `);
  return result.rows;
}

async function readStoredBeneficiariesRaw(
  db: Database,
  expenseIds: readonly ExpenseId[],
) {
  const rows = await getDb(db)
    .select({
      expenseId: expenseReadSnapshot.entityId,
      beneficiaryResult: expenseReadSnapshot.beneficiaryResult,
    })
    .from(expenseReadSnapshot)
    .where(inArray(expenseReadSnapshot.entityId, [...expenseIds]));
  return rows.sort((a, b) => a.expenseId.localeCompare(b.expenseId));
}

const beneficiaryDeclaration = rebuildDeclarations().find(
  (entry) => entry.target === "expense.beneficiaryResult",
)!;

/** Full exhaustive rebuild of both expense.beneficiaryResult and expense.contributions across all live Expenses. */
async function rebuildAllExpenseDerived(db: Database): Promise<void> {
  const rows = await unwrapDb(db).execute<{ id: string }>(
    sql`SELECT id::text AS id FROM "Expense" WHERE "deletedAt" IS NULL ORDER BY id`,
  );
  const allLiveIds = rows.rows.map((r) => r.id);
  if (!allLiveIds.length) return;
  const beneficiariesCompute = fixtureComputes["expense.beneficiaries"]!;
  if (isDerivedSink(beneficiariesCompute)) {
    throw new Error("Unexpected expense.beneficiaries compute shape");
  }
  const values = await beneficiariesCompute(db, allLiveIds);
  await publishSnapshotPage(db, async (tx) => {
    await publishRebuiltValues(tx, beneficiaryDeclaration, allLiveIds, values);
    await refreshExpenseContributions(tx, allLiveIds, { exhaustivePass: true });
    return true;
  });
}

async function settleBaseline(db: Database): Promise<void> {
  await drainObserved(db);
  await rebuildAllExpenseDerived(db);
}

/**
 * Verify that stored ExpenseContribution rows and ExpenseReadSnapshot
 * beneficiaryResult match a full rebuild verbatim, with zero drift.
 */
async function assertMatchesFullRebuild(
  db: Database,
  expenseIds: readonly ExpenseId[],
) {
  const [
    storedBeforeRebuild,
    storedBeneficiariesBeforeRebuild,
    liveBefore,
    liveBeneficiariesBefore,
  ] = await Promise.all([
    readStoredContributionsRaw(db, expenseIds),
    readStoredBeneficiariesRaw(db, expenseIds),
    loadExpenseAllocationsLive(db, { expenseIds, includeFuture: true }),
    loadExpenseBeneficiaryPortions(db, expenseIds),
  ]);
  const storedAllocations = await loadExpenseAllocations(db, {
    expenseIds,
    includeFuture: true,
  });
  expect(storedAllocations).toEqual(liveBefore);

  await rebuildAllExpenseDerived(db);

  const [storedAfterRebuild, storedBeneficiariesAfterRebuild] =
    await Promise.all([
      readStoredContributionsRaw(db, expenseIds),
      readStoredBeneficiariesRaw(db, expenseIds),
    ]);
  expect(storedBeforeRebuild).toEqual(storedAfterRebuild);
  expect(storedBeneficiariesBeforeRebuild).toEqual(
    storedBeneficiariesAfterRebuild,
  );
  const expectedIds = [...new Set(expenseIds)].sort();
  expect(
    storedBeneficiariesBeforeRebuild.map((row) => row.expenseId).sort(),
  ).toEqual(expectedIds);
  expect(liveBefore.length).toBeGreaterThan(0);
  expect(
    [...new Set(storedBeforeRebuild.map((row) => row.expenseId))].sort(),
  ).toEqual([...new Set(liveBefore.map((row) => row.expenseId))].sort());
  for (const row of storedBeneficiariesBeforeRebuild) {
    expect(row.beneficiaryResult?.evidence ?? []).toEqual(
      liveBeneficiariesBefore.get(row.expenseId as ExpenseId) ?? [],
    );
  }
}

describe("targeted expense beneficiary and contribution write capture", () => {
  const ctx = withTestDb("mcp");

  it("targets orphan and directly linked ImportSourceClaim writes without broad sweeps", async () => {
    const db = ctx.db;
    const q = getDb(db);

    await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Claim Alpha",
      kind: "member",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Claim Merchant",
    });
    const runId = await ensureRun(db, ctx.actor, { purpose: "ai_suggest" });

    const purchaseA = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(40),
    });
    const purchaseC = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(60),
    });
    const expenseA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseA.id,
      name: "Synthetic Item A",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expenseC = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseC.id,
      name: "Synthetic Item C",
      date: DATE,
      cost: moneyToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const [rootClaim] = await q
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: alpha.id,
        kind: "mail_message",
        externalKey: "gmail:synthetic-box:root-1",
        checksum: "b".repeat(64),
        firstRunId: runId,
        lastRunId: runId,
      })
      .returning();
    await q.insert(importSourceOrder).values({
      sourceClaimId: rootClaim!.id,
      orderKey: `${vendor.id}/SYN-ORDER-A`,
      purchaseId: purchaseA.id,
      checksum: "b".repeat(64),
      outputFingerprint: "synthetic-fp-a",
    });

    const allIds: ExpenseId[] = [expenseA.id, expenseC.id];
    await settleBaseline(db);

    // 1. New claim without an order -> no expense recomputed, pending read stays non-broad.
    await q.insert(importSourceClaim).values({
      ledgerPartyId: alpha.id,
      kind: "mail_message",
      externalKey: "gmail:synthetic-box:orphan-1",
      checksum: "a".repeat(64),
      firstRunId: runId,
      lastRunId: runId,
    });

    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [] });
    expect(
      await loadExpenseAllocations(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual(
      await loadExpenseAllocationsLive(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    );

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [],
      contributionIds: [],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 2. Claim linked to an order -> editing the claim refreshes ONLY that purchase's expenses.
    await q
      .update(importSourceClaim)
      .set({ externalKey: "gmail:synthetic-box:root-1-renamed" })
      .where(eq(importSourceClaim.id, rootClaim!.id));

    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [expenseA.id] });
    expect(
      await loadExpenseAllocations(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual(
      await loadExpenseAllocationsLive(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    );

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [expenseA.id],
      contributionIds: [expenseA.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);
  });

  it("targets ImportSourceClaim alias, canonical, and owner changes to the claim family", async () => {
    const db = ctx.db;
    const q = getDb(db);

    await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Family Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Family Alpha",
      kind: "member",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Family Beta",
      kind: "member",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Family Merchant",
    });
    const runId = await ensureRun(db, ctx.actor, { purpose: "ai_suggest" });

    const purchaseA = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(40),
    });
    const purchaseB = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(50),
    });
    const purchaseC = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(60),
    });
    const purchaseD = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(70),
    });

    const expenseA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseA.id,
      name: "Synthetic Item A",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expenseB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseB.id,
      name: "Synthetic Item B",
      date: DATE,
      cost: moneyToMinor(50),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expenseC = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseC.id,
      name: "Synthetic Item C",
      date: DATE,
      cost: moneyToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expenseD = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseD.id,
      name: "Synthetic Item D",
      date: DATE,
      cost: moneyToMinor(70),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const [rootClaim] = await q
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: alpha.id,
        kind: "mail_message",
        externalKey: "gmail:synthetic-box:root-1",
        checksum: "b".repeat(64),
        firstRunId: runId,
        lastRunId: runId,
      })
      .returning();
    const [aliasClaim] = await q
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: alpha.id,
        kind: "mail_message",
        externalKey: "gmail:synthetic-box:alias-1",
        checksum: "c".repeat(64),
        canonicalClaimId: rootClaim!.id,
        firstRunId: runId,
        lastRunId: runId,
      })
      .returning();
    const [joinClaim] = await q
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: alpha.id,
        kind: "mail_message",
        externalKey: "gmail:synthetic-box:join-1",
        checksum: "d".repeat(64),
        firstRunId: runId,
        lastRunId: runId,
      })
      .returning();
    await q.insert(importSourceOrder).values([
      {
        sourceClaimId: rootClaim!.id,
        orderKey: `${vendor.id}/SYN-ORDER-A`,
        purchaseId: purchaseA.id,
        checksum: "b".repeat(64),
        outputFingerprint: "synthetic-fp-a",
      },
      {
        sourceClaimId: aliasClaim!.id,
        orderKey: `${vendor.id}/SYN-ORDER-B`,
        purchaseId: purchaseB.id,
        checksum: "c".repeat(64),
        outputFingerprint: "synthetic-fp-b",
      },
      {
        sourceClaimId: joinClaim!.id,
        orderKey: `${vendor.id}/SYN-ORDER-D`,
        purchaseId: purchaseD.id,
        checksum: "d".repeat(64),
        outputFingerprint: "synthetic-fp-d",
      },
    ]);

    const allIds: ExpenseId[] = [
      expenseA.id,
      expenseB.id,
      expenseC.id,
      expenseD.id,
    ];
    await settleBaseline(db);

    // 1. Edit alias claim -> reaches both root (A) and alias (B), never C or D.
    await q
      .update(importSourceClaim)
      .set({ externalKey: "gmail:synthetic-box:alias-1-v2" })
      .where(eq(importSourceClaim.id, aliasClaim!.id));

    const expectedFamilyAB = [expenseA.id, expenseB.id].sort();
    const dirtyWhileAliasPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileAliasPending.isBroad).toBe(false);
    expect([...dirtyWhileAliasPending.dirtyIds].sort()).toEqual(
      expectedFamilyAB,
    );
    expect(
      await loadExpenseAllocations(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual(
      await loadExpenseAllocationsLive(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    );

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: expectedFamilyAB,
      contributionIds: expectedFamilyAB,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 2. Edit canonical root claim -> reaches both root (A) and alias (B).
    await q
      .update(importSourceClaim)
      .set({ externalKey: "gmail:synthetic-box:root-1-v2" })
      .where(eq(importSourceClaim.id, rootClaim!.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: expectedFamilyAB,
      contributionIds: expectedFamilyAB,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 3. Attach joinClaim (D) to rootClaim via canonicalClaimId -> reaches A, B, D (never C).
    await q
      .update(importSourceClaim)
      .set({ canonicalClaimId: rootClaim!.id })
      .where(eq(importSourceClaim.id, joinClaim!.id));

    const expectedFamilyABD = [expenseA.id, expenseB.id, expenseD.id].sort();
    const dirtyWhileJoinPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileJoinPending.isBroad).toBe(false);
    expect([...dirtyWhileJoinPending.dirtyIds].sort()).toEqual(
      expectedFamilyABD,
    );

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: expectedFamilyABD,
      contributionIds: expectedFamilyABD,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 4. Changing rootClaim's owner (ledgerPartyId) -> refreshes family (A, B, D), never unrelated C.
    await q
      .update(importSourceClaim)
      .set({ ledgerPartyId: beta.id })
      .where(eq(importSourceClaim.id, rootClaim!.id));

    const dirtyWhileOwnerPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileOwnerPending.isBroad).toBe(false);
    expect([...dirtyWhileOwnerPending.dirtyIds].sort()).toEqual(
      expectedFamilyABD,
    );
    expect(
      await loadExpenseAllocations(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual(
      await loadExpenseAllocationsLive(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    );

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: expectedFamilyABD,
      contributionIds: expectedFamilyABD,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes shares when binding or unbinding a SourceOrderObservation changes the purchaser", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const household = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Email Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Email Alpha",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Email Merchant",
    });

    const obsPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(85),
    });
    const unrelatedPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(30),
    });
    const obsExpense = await insertWithShortcode(db, "expense", {
      purchaseId: obsPurchase.id,
      name: "Synthetic Accepted Mail Item",
      date: DATE,
      cost: moneyToMinor(85),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const unrelatedExpense = await insertWithShortcode(db, "expense", {
      purchaseId: unrelatedPurchase.id,
      name: "Synthetic Unrelated Item",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const allIds: ExpenseId[] = [obsExpense.id, unrelatedExpense.id];
    const alphaChecksum = "e".repeat(64);
    const alphaOriginal = await syntheticRetainedMail(db, {
      ledgerPartyId: alpha.id,
      vendorId: vendor.id,
      mailboxId: "synthetic-box-alpha",
      messageId: "synthetic-msg-obs-1",
      threadId: "synthetic-thread-obs-1",
      sender: "orders@example.test",
      subject: "Synthetic order accepted",
      receivedAt: new Date("2026-06-20T12:00:00Z"),
      rawChecksum: alphaChecksum,
      content: { bodyText: "Synthetic order", bodyHtml: null, snippet: null },
    });
    const [alphaMail] = await q
      .select()
      .from(email)
      .where(eq(email.orderMailId, alphaOriginal.id));

    await settleBaseline(db);

    const initialBeneficiaries = (
      await loadExpenseAllocations(db, {
        expenseIds: allIds,
        includeFuture: true,
      })
    ).filter((r) => r.role === "beneficiary");
    expect(initialBeneficiaries.map((r) => r.expenseId).sort()).toEqual(
      [...allIds].sort(),
    );
    expect(
      initialBeneficiaries.every((r) => r.ledgerPartyId === household.id),
    ).toBe(true);

    // 1. Insert an unbound SourceOrderObservation (purchaseId = null) -> refreshes nothing.
    const [observation] = await q
      .insert(sourceOrderObservation)
      .values({
        orderKey: `${vendor.id}/SYN-OBS-1`,
        ledgerPartyId: alpha.id,
        emailId: alphaMail!.id,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:synthetic-box-alpha:synthetic-msg-obs-1",
        purchaseId: null,
        vendorId: vendor.id,
        checksum: alphaChecksum,
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: "SYN-OBS-1",
            orderedAt: DATE,
            merchant: "Synthetic Email Merchant",
            currency: "USD",
            printedGrandTotal: 85,
            lines: [],
            payments: [],
            sourceEvent: "confirmation",
          },
        }),
        productBindings: [],
        contentFingerprint: "synthetic-fingerprint-1",
      })
      .returning();

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [],
      contributionIds: [],
      broad: [],
    });

    // 2. Bind the observation WITHOUT touching Purchase, ImportSourceOrder, or Decision.
    await q
      .update(sourceOrderObservation)
      .set({ purchaseId: obsPurchase.id })
      .where(eq(sourceOrderObservation.id, observation!.id));

    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [obsExpense.id] });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [obsExpense.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 8500n,
      }),
    ]);

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [obsExpense.id],
      contributionIds: [obsExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 3. Unbind the observation (purchaseId -> null) -> reverts via previous->purchaseId.
    await q
      .update(sourceOrderObservation)
      .set({ purchaseId: null })
      .where(eq(sourceOrderObservation.id, observation!.id));

    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [obsExpense.id] });
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [obsExpense.id],
      contributionIds: [obsExpense.id],
      broad: [],
    });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [obsExpense.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 8500n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes shares when publishEmailLinkDecision changes the purchaser", async () => {
    const db = ctx.db;
    const q = getDb(db);

    await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Link Household",
      kind: "household",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Link Beta",
      kind: "member",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Link Merchant",
    });

    const linkPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(45),
    });
    const unrelatedPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(30),
    });
    const linkExpense = await insertWithShortcode(db, "expense", {
      purchaseId: linkPurchase.id,
      name: "Synthetic Linked Mail Item",
      date: DATE,
      cost: moneyToMinor(45),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const unrelatedExpense = await insertWithShortcode(db, "expense", {
      purchaseId: unrelatedPurchase.id,
      name: "Synthetic Unrelated Link Item",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const allIds: ExpenseId[] = [linkExpense.id, unrelatedExpense.id];
    const betaChecksum = "f".repeat(64);
    const betaOriginal = await syntheticRetainedMail(db, {
      ledgerPartyId: beta.id,
      vendorId: vendor.id,
      mailboxId: "synthetic-box-beta",
      messageId: "synthetic-msg-link-1",
      threadId: "synthetic-thread-link-1",
      sender: "orders@example.test",
      subject: "Synthetic order linked",
      receivedAt: new Date("2026-06-20T12:00:00Z"),
      rawChecksum: betaChecksum,
      content: { bodyText: "Synthetic order", bodyHtml: null, snippet: null },
    });
    const [betaEvent] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: betaOriginal.id,
        event: "placed",
        orderId: "SYN-LINK-1",
        sourceKey: "synthetic-event-link-1",
      })
      .returning();

    await settleBaseline(db);

    await publishEmailLinkDecision(
      db,
      {
        eventId: betaEvent!.id,
        purchaseId: linkPurchase.id,
        decision: "linked",
        evidenceChecksum: betaChecksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );

    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [linkExpense.id],
      contributionIds: [linkExpense.id],
      broad: [],
    });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [linkExpense.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: beta.id,
        basis: "derived_from_purchaser",
        cents: 4500n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);
  });

  async function seedFinancialAccountFixture(db: Database) {
    const household = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Account Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Account Alpha",
      kind: "member",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Account Beta",
      kind: "member",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Account Merchant",
    });
    const providerA = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Issuer A",
    });

    const cardAccount = await insertWithShortcode(db, "financialAccount", {
      name: "Synthetic Test Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: null,
      primaryCardholderId: alpha.id,
      primaryCardholderMode: "explicit",
      authorizedUsers: [],
      fundingPeriods: [],
    });
    const otherAccount = await insertWithShortcode(db, "financialAccount", {
      name: "Synthetic Unrelated Card",
      identity: { kind: "cash" },
      ledgerPartyId: beta.id,
    });

    const cardPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(100),
    });
    const otherPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(50),
    });

    const cardExpense = await insertWithShortcode(db, "expense", {
      purchaseId: cardPurchase.id,
      name: "Synthetic Card Purchase Line",
      date: DATE,
      cost: moneyToMinor(100),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const otherExpense = await insertWithShortcode(db, "expense", {
      purchaseId: otherPurchase.id,
      name: "Synthetic Other Purchase Line",
      date: DATE,
      cost: moneyToMinor(50),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    await insertSettlementTransaction(db, {
      accountId: cardAccount.id,
      purchaseId: cardPurchase.id,
      kind: "purchase",
      status: "posted",
      amount: 100,
      transactionDate: DATE,
      postedDate: DATE,
    });
    await insertSettlementTransaction(db, {
      accountId: otherAccount.id,
      purchaseId: otherPurchase.id,
      kind: "purchase",
      status: "posted",
      amount: 50,
      transactionDate: DATE,
      postedDate: DATE,
    });

    const allIds: ExpenseId[] = [cardExpense.id, otherExpense.id];
    await settleBaseline(db);

    const cardRole = async (role: "beneficiary" | "funder") =>
      (
        await loadExpenseAllocations(db, {
          expenseIds: [cardExpense.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === role);

    return {
      household,
      alpha,
      beta,
      providerA,
      cardAccount,
      cardExpense,
      allIds,
      cardRole,
    };
  }

  it("ignores FinancialAccount notes/name edits and refreshes fundingPeriods and ledgerPartyId", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const { alpha, cardAccount, cardExpense, allIds, cardRole } =
      await seedFinancialAccountFixture(db);

    // Baseline: unowned credit card with sole cardholder alpha -> beneficiary alpha, funder unowned.
    expect(await cardRole("beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 10000n,
      }),
    ]);
    expect(await cardRole("funder")).toEqual([
      expect.objectContaining({
        ledgerPartyId: null,
        basis: "unowned_account",
        cents: 10000n,
      }),
    ]);

    // Notes edit -> no dirty targets, no expense recomputed.
    await q
      .update(financialAccount)
      .set({ notes: "Synthetic harmless note" })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [] });
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [],
      contributionIds: [],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // Name edit -> no dirty targets, no expense recomputed.
    await q
      .update(financialAccount)
      .set({ name: "Synthetic Renamed Test Card" })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: allIds,
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [] });
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [],
      contributionIds: [],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // fundingPeriods -> funder switches to alpha.
    await q
      .update(financialAccount)
      .set({
        fundingPeriods: [
          {
            ledgerPartyId: alpha.shortcode,
            validFrom: "2026-01-01",
            validTo: "2026-12-31",
          },
        ],
      })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    expect(await cardRole("funder")).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_payment",
        cents: 10000n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);

    // ledgerPartyId -> setting owner to alpha switches beneficiary to alpha (derived_from_payment).
    await q
      .update(financialAccount)
      .set({ ledgerPartyId: alpha.id })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    expect(await cardRole("beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_payment",
        cents: 10000n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes FinancialAccount cardholder columns (authorizedUsers, primaryCardholderId, identity, primaryCardholderMode)", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const { household, beta, cardAccount, cardExpense, allIds, cardRole } =
      await seedFinancialAccountFixture(db);

    // authorizedUsers -> adding beta defeats sole card access -> beneficiary falls back to Household.
    await q
      .update(financialAccount)
      .set({
        authorizedUsers: [
          {
            ledgerPartyId: beta.shortcode,
            validFrom: "2026-01-01",
            validTo: "2026-12-31",
          },
        ],
      })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    expect(await cardRole("beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 10000n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);

    // Clear authorizedUsers so sole cardholder takes effect again.
    await q
      .update(financialAccount)
      .set({ authorizedUsers: [] })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // primaryCardholderId -> beneficiary switches from alpha to beta.
    await q
      .update(financialAccount)
      .set({ primaryCardholderId: beta.id })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    expect(await cardRole("beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: beta.id,
        basis: "derived_from_purchaser",
        cents: 10000n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);

    // identity (effective-field classification gate for primaryCardholderId) -> bank_account clears effective cardholder.
    await q
      .update(financialAccount)
      .set({ identity: { kind: "bank_account", accountType: "checking" } })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    expect(await cardRole("beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 10000n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);

    // Restore credit_card identity, then switch primaryCardholderMode explicit -> inherit.
    await q
      .update(financialAccount)
      .set({ identity: { kind: "credit_card", network: "visa" } })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    await q
      .update(financialAccount)
      .set({ primaryCardholderMode: "inherit" })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes FinancialAccount cardNumbers, providerVendorId, and deletedAt", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const {
      household,
      alpha,
      providerA,
      cardAccount,
      cardExpense,
      allIds,
      cardRole,
    } = await seedFinancialAccountFixture(db);

    // cardNumbers -> triggers targeted refresh of cardExpense only.
    await q
      .update(financialAccount)
      .set({
        cardNumbers: [
          {
            last4: "4242",
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
      })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // providerVendorId -> triggers targeted refresh of cardExpense only.
    await q
      .update(financialAccount)
      .set({ providerVendorId: providerA.id })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // Give cardAccount an owner, then soft-delete it -> payment-derived shares drop.
    await q
      .update(financialAccount)
      .set({ ledgerPartyId: alpha.id })
      .where(eq(financialAccount.id, cardAccount.id));
    await drainObserved(db);

    await q
      .update(financialAccount)
      .set({ deletedAt: new Date() })
      .where(eq(financialAccount.id, cardAccount.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [cardExpense.id],
      contributionIds: [cardExpense.id],
      broad: [],
    });
    expect(await cardRole("funder")).toEqual([
      expect.objectContaining({
        ledgerPartyId: null,
        basis: "unknown",
        cents: 10000n,
      }),
    ]);
    expect(await cardRole("beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 10000n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes reimported purchase shares when the accepted observation clears emailId or is deleted", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const household = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Reimport Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Reimport Alpha",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Reimport Merchant",
    });
    const runId = await ensureRun(db, ctx.actor, { purpose: "ai_suggest" });

    const checksum = "1".repeat(64);
    const original = await syntheticRetainedMail(db, {
      ledgerPartyId: alpha.id,
      vendorId: vendor.id,
      mailboxId: "synthetic-reimport-box",
      messageId: "synthetic-reimport-msg-1",
      threadId: "synthetic-reimport-thread-1",
      sender: "orders@example.test",
      subject: "Synthetic reimport order",
      receivedAt: new Date("2026-06-20T12:00:00Z"),
      rawChecksum: checksum,
      content: { bodyText: "Synthetic order", bodyHtml: null, snippet: null },
    });
    const [alphaMail] = await q
      .select()
      .from(email)
      .where(eq(email.orderMailId, original.id));

    const [obs] = await appendOrderEvidence(db, [
      {
        emailId: alphaMail!.id,
        orderKey: `${vendor.id}/SYN-REIMPORT-1`,
        input: {
          ledgerPartyId: alpha.id,
          vendorId: vendor.id,
          vendorAccountId: null,
          runId,
          source: {
            kind: "mail_message",
            externalKey:
              "gmail:synthetic-reimport-box:synthetic-reimport-msg-1",
            checksum,
          },
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: "SYN-REIMPORT-1",
              orderedAt: DATE,
              merchant: "Synthetic Reimport Merchant",
              currency: "USD",
              printedGrandTotal: 65,
              lines: [
                {
                  title: "Synthetic Reimport Item",
                  amount: 65,
                  quantity: 1,
                },
              ],
              payments: [],
              sourceEvent: "confirmation",
            },
          }),
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      },
    ]);
    expect(obs).toBeDefined();

    // 1. Accept against Purchase A through commitOrderEvidence.
    await withMoneyLock(db, async (tx) => {
      await commitOrderEvidence(tx, ctx.actor, {
        observations: [obs!],
        decisions: [],
        acceptedReplayObservations: new Set(),
        reimportProofs: [],
        explicitReceiptObservationIds: [],
        applyDefaultTrade: false,
      });
    });
    const [obsAfterFirst] = await q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, obs!.id));
    const purchaseAId = obsAfterFirst!.purchaseId!;
    expect(purchaseAId).toBeTruthy();

    // 2. Detach Purchase A's expense, soft-delete Purchase A, and reimport to Purchase B.
    await q
      .update(expense)
      .set({ purchaseId: null })
      .where(eq(expense.purchaseId, purchaseAId));
    await q
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, purchaseAId));

    await withMoneyLock(db, async (tx) => {
      const { decisions, proofs } = await prepareDeletedPurchaseReimport(tx, [
        obsAfterFirst!,
      ]);
      await commitOrderEvidence(tx, ctx.actor, {
        observations: [obsAfterFirst!],
        decisions,
        acceptedReplayObservations: new Set(),
        reimportProofs: proofs,
        explicitReceiptObservationIds: [],
        applyDefaultTrade: false,
      });
    });

    const livePurchases = await q
      .select()
      .from(purchase)
      .where(sql`${purchase.deletedAt} IS NULL`);
    const purchaseB = livePurchases.find((p) => p.id !== purchaseAId);
    expect(purchaseB).toBeDefined();
    const [expenseB] = await q
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, purchaseB!.id));
    expect(expenseB).toBeDefined();

    // Materialize Purchase B: beneficiary is alpha (via reimport-purchase Decision -> obs -> alphaMail).
    await settleBaseline(db);
    const baselineBeneficiary = (
      await loadExpenseAllocations(db, {
        expenseIds: [expenseB!.id],
        includeFuture: true,
      })
    ).filter((r) => r.role === "beneficiary");
    expect(baselineBeneficiary).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 6500n,
      }),
    ]);

    // 3a. Clear obs.emailId -> live allocation falls back to Household; B must be pending and refreshed.
    await q
      .update(sourceOrderObservation)
      .set({ emailId: null })
      .where(eq(sourceOrderObservation.id, obs!.id));

    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: [expenseB!.id],
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [expenseB!.id] });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [expenseB!.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 6500n,
      }),
    ]);

    const clearedDrain = await drainObserved(db);
    expect(clearedDrain).toEqual({
      beneficiaryIds: [expenseB!.id],
      contributionIds: [expenseB!.id],
      broad: [],
    });
    expect(
      (await readStoredContributionsRaw(db, [expenseB!.id])).filter(
        (r) => r.role === "beneficiary",
      ),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        amountCents: "6500",
      }),
    ]);
    await assertMatchesFullRebuild(db, [expenseB!.id]);

    // 3b. Restore obs.emailId, drain back to alpha, then DELETE the observation -> B must still be pending and refreshed.
    await q
      .update(sourceOrderObservation)
      .set({ emailId: alphaMail!.id })
      .where(eq(sourceOrderObservation.id, obs!.id));
    expect(await drainObserved(db)).toEqual({
      beneficiaryIds: [expenseB!.id],
      contributionIds: [expenseB!.id],
      broad: [],
    });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [expenseB!.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 6500n,
      }),
    ]);

    await q
      .delete(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, obs!.id));

    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: [expenseB!.id],
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [expenseB!.id] });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [expenseB!.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 6500n,
      }),
    ]);

    const deletedDrain = await drainObserved(db);
    expect(deletedDrain).toEqual({
      beneficiaryIds: [expenseB!.id],
      contributionIds: [expenseB!.id],
      broad: [],
    });
    expect(
      (await readStoredContributionsRaw(db, [expenseB!.id])).filter(
        (r) => r.role === "beneficiary",
      ),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        amountCents: "6500",
      }),
    ]);
    await assertMatchesFullRebuild(db, [expenseB!.id]);
  });

  it("refreshes surviving purchase shares when retractAutomaticEmailLinks withdraws a link naming an absorbed merged purchase", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const household = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Merge Link Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Merge Link Alpha",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Merge Link Merchant",
    });

    const purchaseA = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(55),
    });
    const purchaseB = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(55),
    });
    const expenseB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseB.id,
      name: "Synthetic Survivor Expense",
      date: DATE,
      cost: moneyToMinor(55),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const checksum = "2".repeat(64);
    const original = await syntheticRetainedMail(db, {
      ledgerPartyId: alpha.id,
      vendorId: vendor.id,
      mailboxId: "synthetic-merge-box",
      messageId: "synthetic-merge-msg-1",
      threadId: "synthetic-merge-thread-1",
      sender: "orders@example.test",
      subject: "Synthetic merge link order",
      receivedAt: new Date("2026-06-20T12:00:00Z"),
      rawChecksum: checksum,
      content: { bodyText: "Synthetic order", bodyHtml: null, snippet: null },
    });
    const [alphaMail] = await q
      .select()
      .from(email)
      .where(eq(email.orderMailId, original.id));
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: original.id,
        event: "placed",
        orderId: "SYN-MERGE-1",
        sourceKey: "synthetic-merge-event-1",
      })
      .returning();

    // 1. Automatic link on A, then merge A into B with real mergePurchases, then rebuild.
    await publishEmailLinkDecision(
      db,
      {
        eventId: event!.id,
        purchaseId: purchaseA.id,
        decision: "linked",
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "agent",
      },
      "automatic",
    );
    await mergePurchases(
      db,
      { keepId: purchaseB.shortcode, mergeIds: [purchaseA.shortcode] },
      ctx.actor,
    );
    await settleBaseline(db);

    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [expenseB.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 5500n,
      }),
    ]);

    // 2. Withdraw automatic links via real writer (keeps purchaseA.id in withdrawal Decision).
    await retractAutomaticEmailLinks(db, {
      emailId: alphaMail!.id,
      evidenceChecksum: checksum,
      decidedByUserId: ctx.actor.userId,
    });

    // Pending read resolves A -> B and returns Household immediately.
    expect(
      await checkDirtyExpenseContributions(db, {
        expenseIds: [expenseB.id],
        includeFuture: true,
      }),
    ).toEqual({ isBroad: false, dirtyIds: [expenseB.id] });
    expect(
      (
        await loadExpenseAllocations(db, {
          expenseIds: [expenseB.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        cents: 5500n,
      }),
    ]);

    // Drain refreshes expenseB and stored rows match full rebuild.
    const retractDrain = await drainObserved(db);
    expect(retractDrain).toEqual({
      beneficiaryIds: [expenseB.id],
      contributionIds: [expenseB.id],
      broad: [],
    });
    expect(
      (await readStoredContributionsRaw(db, [expenseB.id])).filter(
        (r) => r.role === "beneficiary",
      ),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        basis: "assumed_household",
        amountCents: "5500",
      }),
    ]);
    await assertMatchesFullRebuild(db, [expenseB.id]);

    // 3. A write to the absorbed Purchase also reaches an Expense left on it.
    const stranded = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseA.id,
      name: "Synthetic Stranded Expense",
      date: DATE,
      cost: moneyToMinor(5),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await settleBaseline(db);
    await q
      .update(purchase)
      .set({ purchaserOverrideId: alpha.id })
      .where(eq(purchase.id, purchaseA.id));
    const pending = await checkDirtyExpenseContributions(db, {
      expenseIds: [expenseB.id, stranded.id],
      includeFuture: true,
    });
    expect(pending.isBroad).toBe(false);
    expect(new Set(pending.dirtyIds)).toEqual(
      new Set([expenseB.id, stranded.id]),
    );
  });

  async function projectFixture() {
    const db = ctx.db;
    const q = getDb(db);

    await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Project Household",
      kind: "household",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Project Merchant",
    });
    const [householdProject] = await insertEntityFixtures(
      db,
      project,
      "project",
      [{ shortcode: "PRJ-HSHD", name: "Synthetic Household Food" }],
    );
    if (!householdProject) {
      throw new Error("Expected PRJ-HSHD project fixture");
    }
    const projectA = await insertWithShortcode(db, "project", {
      name: "Synthetic Remodel Project",
      defaultTrade: "building",
    });
    await q
      .update(productCategory)
      .set({ feature: null })
      .where(eq(productCategory.feature, "food"));
    const category = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Pantry Category",
      feature: null,
    });
    const product = await insertWithShortcode(db, "product", {
      name: "Synthetic Pantry Item",
      categoryId: category.id,
    });
    const purchaseRow = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(90),
    });

    const expenseProj = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projectA.id,
      name: "Synthetic Project Expense",
      date: DATE,
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expenseFood = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      productId: product.id,
      name: "Synthetic Food Expense",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      trade: "building",
      future: false,
    });
    const unrelatedExpense = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Unrelated Expense",
      date: DATE,
      cost: moneyToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const allIds: ExpenseId[] = [
      expenseProj.id,
      expenseFood.id,
      unrelatedExpense.id,
    ];
    await settleBaseline(db);

    const projectIdOf = async (id: ExpenseId) => {
      const rows = await loadExpenseAllocations(db, {
        expenseIds: [id],
        includeFuture: true,
      });
      return rows[0]?.projectId ?? null;
    };
    const storedProjectIdOf = async (id: ExpenseId) => {
      const rows = await readStoredContributionsRaw(db, [id]);
      return rows[0]?.projectId ?? null;
    };

    expect(await storedProjectIdOf(expenseProj.id)).toBe(projectA.id);
    expect(await storedProjectIdOf(expenseFood.id)).toBeNull();

    return {
      db,
      q,
      householdProject,
      projectA,
      category,
      product,
      expenseProj,
      expenseFood,
      allIds,
      projectIdOf,
      storedProjectIdOf,
    };
  }

  it("clears a contribution's project when the Project is deleted", async () => {
    const {
      db,
      q,
      projectA,
      expenseProj,
      allIds,
      projectIdOf,
      storedProjectIdOf,
    } = await projectFixture();

    // Soft-delete projectA -> pending read clears projectId, drain refreshes stored row, matches rebuild.
    await q
      .update(project)
      .set({ deletedAt: new Date() })
      .where(eq(project.id, projectA.id));

    expect(await projectIdOf(expenseProj.id)).toBeNull();
    const projectDrain = await drainObserved(db);
    expect(projectDrain.contributionIds).toContain(expenseProj.id);
    expect(await storedProjectIdOf(expenseProj.id)).toBeNull();
    await assertMatchesFullRebuild(db, allIds);
  });

  it("follows ProductCategory feature and Product category changes to a contribution's project", async () => {
    const {
      db,
      householdProject,
      category,
      product,
      expenseFood,
      allIds,
      projectIdOf,
      storedProjectIdOf,
    } = await projectFixture();

    // Set ProductCategory feature to "food" via real writer -> pending read & drain resolve PRJ-HSHD.
    await updateProductCategory(
      db,
      category.shortcode,
      { feature: "food" },
      ctx.actor,
    );

    expect(await projectIdOf(expenseFood.id)).toBe(householdProject.id);
    const featureDrain = await drainObserved(db);
    expect(featureDrain.contributionIds).toEqual([expenseFood.id]);
    expect(await storedProjectIdOf(expenseFood.id)).toBe(householdProject.id);
    await assertMatchesFullRebuild(db, allIds);

    // Clear Product.categoryId via real writer -> pending read & drain clear PRJ-HSHD.
    await updateProduct(db, product.id, { categoryId: null }, ctx.actor);

    expect(await projectIdOf(expenseFood.id)).toBeNull();
    const productDrain = await drainObserved(db);
    expect(productDrain.contributionIds).toEqual([expenseFood.id]);
    expect(await storedProjectIdOf(expenseFood.id)).toBeNull();
    await assertMatchesFullRebuild(db, allIds);
  });
});
