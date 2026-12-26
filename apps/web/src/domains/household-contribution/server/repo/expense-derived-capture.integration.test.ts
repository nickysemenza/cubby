import type { ExpenseId } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, inArray, sql } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import {
  loadExpenseAllocations,
  loadExpenseAllocationsLive,
  loadExpenseBeneficiaryPortions,
} from "~/domains/household-contribution/server/repo/allocation";
import { checkDirtyExpenseContributions } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  email,
  expenseReadSnapshot,
  financialAccount,
  importSourceClaim,
  importSourceOrder,
  orderMailEvent,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import {
  drainStoredDerived,
  fixtureComputes,
} from "~/server/testing/derived-refresh";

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

  await drainStoredDerived(db);

  const [storedAfterRebuild, storedBeneficiariesAfterRebuild] =
    await Promise.all([
      readStoredContributionsRaw(db, expenseIds),
      readStoredBeneficiariesRaw(db, expenseIds),
    ]);
  expect(storedBeforeRebuild).toEqual(storedAfterRebuild);
  expect(storedBeneficiariesBeforeRebuild).toEqual(
    storedBeneficiariesAfterRebuild,
  );
  for (const row of storedBeneficiariesBeforeRebuild) {
    expect(row.beneficiaryResult?.evidence ?? []).toEqual(
      liveBeneficiariesBefore.get(row.expenseId as ExpenseId) ?? [],
    );
  }
}

describe("targeted expense beneficiary and contribution write capture", () => {
  const ctx = withTestDb("mcp");

  it("targets ImportSourceClaim writes to linked order families and serves pending reads without broad sweeps", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const household = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const alpha = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Claim Alpha",
      kind: "member",
    });
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Claim Beta",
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

    const allIds: ExpenseId[] = [
      expenseA.id,
      expenseB.id,
      expenseC.id,
      expenseD.id,
    ];
    await drainStoredDerived(db);
    expect(household.id).toBeTruthy();

    // 1. New claim without an order -> no expense recomputed, pending read stays non-broad.
    const [orphanClaim] = await q
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: alpha.id,
        kind: "mail_message",
        externalKey: "gmail:synthetic-box:orphan-1",
        checksum: "a".repeat(64),
        firstRunId: runId,
        lastRunId: runId,
      })
      .returning();
    expect(orphanClaim).toBeDefined();

    const dirtyWhileOrphanPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileOrphanPending).toEqual({ isBroad: false, dirtyIds: [] });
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

    const orphanDrain = await drainObserved(db);
    expect(orphanDrain).toEqual({
      beneficiaryIds: [],
      contributionIds: [],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 2. Claim linked to an order -> editing the claim refreshes ONLY that purchase's expenses.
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
    await drainObserved(db);

    await q
      .update(importSourceClaim)
      .set({ externalKey: "gmail:synthetic-box:root-1-renamed" })
      .where(eq(importSourceClaim.id, rootClaim!.id));

    const dirtyWhileLinkedPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileLinkedPending).toEqual({
      isBroad: false,
      dirtyIds: [expenseA.id],
    });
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

    const linkedDrain = await drainObserved(db);
    expect(linkedDrain).toEqual({
      beneficiaryIds: [expenseA.id],
      contributionIds: [expenseA.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 3. Alias claim + canonical root changes -> refreshes the whole family (A + B), never unrelated C.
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
    await q.insert(importSourceOrder).values({
      sourceClaimId: aliasClaim!.id,
      orderKey: `${vendor.id}/SYN-ORDER-B`,
      purchaseId: purchaseB.id,
      checksum: "c".repeat(64),
      outputFingerprint: "synthetic-fp-b",
    });
    await drainObserved(db);

    // 3a. Edit alias claim -> reaches both root (A) and alias (B).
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

    const aliasDrain = await drainObserved(db);
    expect(aliasDrain).toEqual({
      beneficiaryIds: expectedFamilyAB,
      contributionIds: expectedFamilyAB,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 3b. Edit canonical root claim -> reaches both root (A) and alias (B).
    await q
      .update(importSourceClaim)
      .set({ externalKey: "gmail:synthetic-box:root-1-v2" })
      .where(eq(importSourceClaim.id, rootClaim!.id));
    const rootDrain = await drainObserved(db);
    expect(rootDrain).toEqual({
      beneficiaryIds: expectedFamilyAB,
      contributionIds: expectedFamilyAB,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 3c. Attach another claim (linked to purchaseD) as an alias of rootClaim via canonicalClaimId change.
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
    await q.insert(importSourceOrder).values({
      sourceClaimId: joinClaim!.id,
      orderKey: `${vendor.id}/SYN-ORDER-D`,
      purchaseId: purchaseD.id,
      checksum: "d".repeat(64),
      outputFingerprint: "synthetic-fp-d",
    });
    await drainObserved(db);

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

    const joinDrain = await drainObserved(db);
    expect(joinDrain).toEqual({
      beneficiaryIds: expectedFamilyABD,
      contributionIds: expectedFamilyABD,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 4. Changing a claim's owner (ledgerPartyId) -> refreshes family (A, B, D), never unrelated C.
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

    const ownerDrain = await drainObserved(db);
    expect(ownerDrain).toEqual({
      beneficiaryIds: expectedFamilyABD,
      contributionIds: expectedFamilyABD,
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes shares when accepting or linking an email changes the purchaser without touching Purchase or ImportSourceOrder", async () => {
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
    const beta = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Email Beta",
      kind: "member",
    });
    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Email Merchant",
    });

    const obsPurchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: DATE,
      statedTotal: moneyToMinor(85),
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

    const obsExpense = await insertWithShortcode(db, "expense", {
      purchaseId: obsPurchase.id,
      name: "Synthetic Accepted Mail Item",
      date: DATE,
      cost: moneyToMinor(85),
      costType: "materials",
      lineKind: "principal",
      future: false,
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
      name: "Synthetic Unrelated Item",
      date: DATE,
      cost: moneyToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const allIds: ExpenseId[] = [
      obsExpense.id,
      linkExpense.id,
      unrelatedExpense.id,
    ];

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

    await drainStoredDerived(db);

    // Baseline: all three fall back to Household beneficiary.
    const initialBeneficiaries = (
      await loadExpenseAllocations(db, {
        expenseIds: allIds,
        includeFuture: true,
      })
    ).filter((r) => r.role === "beneficiary");
    expect(
      initialBeneficiaries.every((r) => r.ledgerPartyId === household.id),
    ).toBe(true);

    // 5a. Insert an unbound SourceOrderObservation (purchaseId = null) -> refreshes nothing.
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

    const unboundDrain = await drainObserved(db);
    expect(unboundDrain).toEqual({
      beneficiaryIds: [],
      contributionIds: [],
      broad: [],
    });

    // 5b. Bind the observation to obsPurchase WITHOUT touching Purchase, ImportSourceOrder, or Decision.
    await q
      .update(sourceOrderObservation)
      .set({ purchaseId: obsPurchase.id })
      .where(eq(sourceOrderObservation.id, observation!.id));

    // Pending read immediately reflects alpha as purchaser-derived beneficiary, without broad sweep.
    const dirtyWhileObsPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileObsPending).toEqual({
      isBroad: false,
      dirtyIds: [obsExpense.id],
    });
    const pendingObsAllocations = await loadExpenseAllocations(db, {
      expenseIds: [obsExpense.id],
      includeFuture: true,
    });
    expect(
      pendingObsAllocations.filter((r) => r.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: alpha.id,
        basis: "derived_from_purchaser",
        cents: 8500n,
      }),
    ]);

    const boundDrain = await drainObserved(db);
    expect(boundDrain).toEqual({
      beneficiaryIds: [obsExpense.id],
      contributionIds: [obsExpense.id],
      broad: [],
    });
    await assertMatchesFullRebuild(db, allIds);

    // 5c. Link beta's email to linkPurchase via publishEmailLinkDecision -> updates linkExpense to beta.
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
    const linkDrain = await drainObserved(db);
    expect(linkDrain).toEqual({
      beneficiaryIds: [linkExpense.id],
      contributionIds: [linkExpense.id],
      broad: [],
    });
    const linkedAllocations = await loadExpenseAllocations(db, {
      expenseIds: [linkExpense.id],
      includeFuture: true,
    });
    expect(linkedAllocations.filter((r) => r.role === "beneficiary")).toEqual([
      expect.objectContaining({
        ledgerPartyId: beta.id,
        basis: "derived_from_purchaser",
        cents: 4500n,
      }),
    ]);
    await assertMatchesFullRebuild(db, allIds);

    // 5d. Undo/unbind the SourceOrderObservation (purchaseId -> null) -> reverts obsExpense via previous->purchaseId.
    await q
      .update(sourceOrderObservation)
      .set({ purchaseId: null })
      .where(eq(sourceOrderObservation.id, observation!.id));

    const dirtyWhileUnbindPending = await checkDirtyExpenseContributions(db, {
      expenseIds: allIds,
      includeFuture: true,
    });
    expect(dirtyWhileUnbindPending).toEqual({
      isBroad: false,
      dirtyIds: [obsExpense.id],
    });
    const unbindDrain = await drainObserved(db);
    expect(unbindDrain).toEqual({
      beneficiaryIds: [obsExpense.id],
      contributionIds: [obsExpense.id],
      broad: [],
    });
    const revertedAllocations = await loadExpenseAllocations(db, {
      expenseIds: [obsExpense.id],
      includeFuture: true,
    });
    expect(revertedAllocations.filter((r) => r.role === "beneficiary")).toEqual(
      [
        expect.objectContaining({
          ledgerPartyId: household.id,
          basis: "assumed_household",
          cents: 8500n,
        }),
      ],
    );
    await assertMatchesFullRebuild(db, allIds);
  });

  it("refreshes on every FinancialAccount column read by allocation/purchaser logic and ignores notes/name edits", async () => {
    const db = ctx.db;
    const q = getDb(db);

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
    await drainStoredDerived(db);

    const cardRole = async (role: "beneficiary" | "funder") =>
      (
        await loadExpenseAllocations(db, {
          expenseIds: [cardExpense.id],
          includeFuture: true,
        })
      ).filter((r) => r.role === role);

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

    // 1. fundingPeriods -> funder switches to alpha.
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

    // 2. authorizedUsers -> adding beta defeats sole card access -> beneficiary falls back to Household.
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

    // 3. primaryCardholderId -> beneficiary switches from alpha to beta.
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

    // 4. identity (effective-field classification gate for primaryCardholderId) -> switching to bank_account clears effective cardholder -> beneficiary falls back to Household.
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

    // Restore credit_card identity.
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

    // 5. primaryCardholderMode -> switching explicit -> inherit triggers targeted refresh.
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

    // 6. cardNumbers -> triggers targeted refresh of cardExpense only.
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

    // 7. providerVendorId -> triggers targeted refresh of cardExpense only.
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

    // 8. ledgerPartyId -> setting owner to alpha switches beneficiary to alpha (derived_from_payment).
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

    // 9. deletedAt -> soft-deleting account drops payment-derived shares.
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
});
