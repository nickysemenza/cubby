import { productQuantityUnitSchema } from "@cubby/schemas/expense-fields";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { loadExpenseProvenance } from "~/domains/expense/server/repo/provenance";
import { expenseAttributionSummary } from "~/domains/expense/server/repo/report-summary";
import {
  createLedgerParty,
  updateLedgerParty,
} from "~/domains/ledger-party/server/repo/ledger-party";
import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { expense, financialAccount } from "~/server/db/schema";
import { drainStoredDerived } from "~/server/testing/derived-refresh";

import { loadExpenseAllocations } from "./allocation";
import { refreshExpenseContributions } from "./expense-contribution-store";
import { householdContributionLedger, projectContribution } from "./reports";

describe("household contribution reports", () => {
  const ctx = withTestDb("mcp");

  it("includes planned future Expenses in project cost but excludes them from household as-of positions", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Future contribution fixture",
    });
    const { output: futureExpense } = await createRepoEntity(ctx, "expense", {
      name: "Planned fixture expense",
      cost: 125,
      date: "2026-08-01",
      costType: "materials",
      trade: "other",
      future: true,
      projectId: project.id,
    });

    const [household, projectReport] = await Promise.all([
      householdContributionLedger(ctx.db, { asOf: "2026-08-23" }),
      projectContribution(ctx.db, {
        projectId: project.id,
        includeSubprojects: true,
      }),
    ]);

    expect(household.checks.expenseTotal).toBe(0);
    expect(household.gaps).toEqual([]);
    expect(projectReport.wholeGroupCost).toBe(125);
    // The beneficiary is still `missing_*` because this fixture DB has no
    // household LedgerParty, so the assumed-household arm cannot fire. That is
    // load-bearing, not incidental — with a household party present this would
    // aggregate instead.
    expect(projectReport.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing_beneficiaries",
          targetIds: [futureExpense.id],
        }),
      ]),
    );
    // A future Expense has no funder because it is not due yet, which is a
    // status rather than a reconciliation gap. It reports as one aggregated
    // entry carrying a count, and never as `missing_funders`.
    expect(projectReport.gaps.map((gap) => gap.code)).not.toContain(
      "missing_funders",
    );
    expect(
      projectReport.gaps.find((gap) => gap.code === "funder_not_yet_paid"),
    ).toMatchObject({ amount: 125, count: 1, targetIds: [] });
  });

  it("scopes expenses, reconciliation gaps, and transfers to [since, asOf] and rejects inverted ranges", async () => {
    const { output: alice } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
    });
    const { output: bob } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
    });
    const { output: earlyExpense } = await createRepoEntity(ctx, "expense", {
      name: "Pre-window unattributed fixture",
      cost: 40,
      date: "2020-06-15",
      costType: "materials",
      trade: "other",
      beneficiaries: [{ partyId: alice.id, weight: 1 }],
    });
    const { output: inWindowExpense } = await createRepoEntity(ctx, "expense", {
      name: "In-window funded fixture",
      cost: 60,
      date: "2022-03-10",
      costType: "materials",
      trade: "other",
      funders: [{ partyId: alice.id, weight: 1 }],
      beneficiaries: [
        { partyId: alice.id, weight: 1 },
        { partyId: bob.id, weight: 1 },
      ],
    });
    await createLedgerTransfer(
      ctx.db,
      {
        date: "2020-07-01",
        fromPartyId: bob.id,
        toPartyId: alice.id,
        amount: 20,
        notes: "Pre-window settlement transfer",
        evidenceTransactionIds: [],
        sourceClaims: [],
      },
      ctx.actor,
    );
    await createLedgerTransfer(
      ctx.db,
      {
        date: "2022-03-15",
        fromPartyId: bob.id,
        toPartyId: alice.id,
        amount: 30,
        notes: "In-window settlement transfer",
        evidenceTransactionIds: [],
        sourceClaims: [],
      },
      ctx.actor,
    );

    const allTime = await householdContributionLedger(ctx.db, {
      asOf: "2022-12-31",
    });
    expect(allTime.since).toBeNull();
    expect(allTime.checks.expenseTotal).toBe(100);
    expect(
      allTime.gaps.some(
        (gap) =>
          gap.code === "missing_funders" &&
          gap.targetIds.includes(earlyExpense.id),
      ),
    ).toBe(true);

    const scoped = await householdContributionLedger(ctx.db, {
      since: "2021-01-01",
      asOf: "2022-12-31",
    });
    expect(scoped.since).toBe("2021-01-01");
    expect(scoped.asOf).toBe("2022-12-31");
    expect(scoped.checks.expenseTotal).toBe(60);
    expect(scoped.checks.consumedTotal).toBe(60);
    expect(scoped.checks.fundedTotal).toBe(60);
    expect(scoped.checks.transferNet).toBe(0);
    expect(scoped.checks.positionNet).toBe(0);
    expect(scoped.unattributed.funding).toBe(0);
    expect(
      scoped.gaps.some(
        (gap) =>
          gap.code === "missing_funders" &&
          gap.targetIds.includes(earlyExpense.id),
      ),
    ).toBe(false);
    expect(
      scoped.gaps.some((gap) => gap.targetIds.includes(inWindowExpense.id)),
    ).toBe(false);
    const aliceRow = scoped.parties.find((p) => p.party.id === alice.id);
    const bobRow = scoped.parties.find((p) => p.party.id === bob.id);
    expect(aliceRow).toMatchObject({
      initiallyOutlaid: 60,
      consumed: 30,
      transfersReceived: 30,
      position: 0,
    });
    expect(bobRow).toMatchObject({
      initiallyOutlaid: 0,
      consumed: 30,
      transfersSent: 30,
      position: 0,
    });

    await expect(
      householdContributionLedger(ctx.db, {
        since: "2023-01-01",
        asOf: "2022-12-31",
      }),
    ).rejects.toMatchObject({ reason: "INVALID_INPUT" });
  });

  it("enforces household-only activeFrom, derives pre-household solo funding, and gates assumed_household beneficiary", async () => {
    const { output: memberA } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Solo Member A",
      kind: "member",
    });
    const { output: memberB } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Solo Member B",
      kind: "member",
    });
    const { output: household } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
      activeFrom: "2022-01-01",
    });

    await expect(
      createLedgerParty(
        ctx.db,
        {
          name: "Invalid member activeFrom",
          kind: "member",
          activeFrom: "2022-01-01",
          notes: null,
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "INVALID_INPUT" });

    await expect(
      updateLedgerParty(
        ctx.db,
        memberA.id,
        { activeFrom: "2022-01-01" },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "INVALID_INPUT" });

    const { output: vendor } = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Retailer",
    });
    const { output: vaA } = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: memberA.id,
    });
    const { output: vaB } = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: memberB.id,
    });
    const { output: acctB } = await createRepoEntity(ctx, "financialAccount", {
      name: "Member B Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberB.id,
      authorizedUsers: [
        { ledgerPartyId: memberA.id, validFrom: null, validTo: null },
      ],
    });
    const { output: deletedAcct, entityId: deletedAcctId } =
      await createRepoEntity(ctx, "financialAccount", {
        name: "Retired Card",
        identity: { kind: "cash" },
        ledgerPartyId: memberA.id,
      });

    // Pre-H unbacked order on Member A's VendorAccount -> assumed_solo_purchaser (Member A).
    const { output: purPreA } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: vaA.id,
      date: "2020-05-10",
      statedTotal: 45,
    });
    const { output: expPreA, entityId: expPreAId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Pre-H Member A item",
        cost: 45,
        date: "2020-05-10",
        costType: "materials",
        trade: "other",
        purchaseId: purPreA.id,
      },
    );

    // Pre-H unbacked order on Member B's VendorAccount -> assumed_solo_purchaser (Member B).
    const { output: purPreB } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: vaB.id,
      date: "2020-08-15",
      statedTotal: 30,
    });
    const { output: expPreB, entityId: expPreBId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Pre-H Member B item",
        cost: 30,
        date: "2020-08-15",
        costType: "materials",
        trade: "other",
        purchaseId: purPreB.id,
      },
    );

    // Pre-H order on Member A's VendorAccount paid by Member B's card -> bank payment wins.
    const { output: purPreCrossPaid } = await createRepoEntity(
      ctx,
      "purchase",
      {
        vendorId: vendor.id,
        vendorAccountId: vaA.id,
        date: "2020-06-01",
        statedTotal: 25,
      },
    );
    const { entityId: expPreCrossPaidId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Pre-H cross-paid item",
        cost: 25,
        date: "2020-06-01",
        costType: "materials",
        trade: "other",
        purchaseId: purPreCrossPaid.id,
      },
    );
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: acctB.id,
      amount: 25,
      kind: "purchase",
      status: "posted",
      transactionDate: "2020-06-01",
      postedDate: "2020-06-01",
      allocations: [{ purchaseId: purPreCrossPaid.id, amount: 25 }],
    });

    // Pre-H order settled on a soft-deleted account must stay unresolved (unknown),
    // never falling back to assumed_solo_purchaser.
    const { output: purDeletedAcct } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: vaA.id,
      date: "2020-06-15",
      statedTotal: 22,
    });
    const { entityId: expDeletedAcctId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Pre-H deleted-account item",
        cost: 22,
        date: "2020-06-15",
        costType: "materials",
        trade: "other",
        purchaseId: purDeletedAcct.id,
      },
    );
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: deletedAcct.id,
      amount: 22,
      kind: "purchase",
      status: "posted",
      transactionDate: "2020-06-15",
      postedDate: "2020-06-15",
      allocations: [{ purchaseId: purDeletedAcct.id, amount: 22 }],
    });
    await unwrapDb(ctx.db)
      .update(financialAccount)
      .set({ deletedAt: new Date() })
      .where(eq(financialAccount.id, deletedAcctId));

    // Pre-H ownerless standalone expense must NOT fall back to assumed_household.
    const { output: expPreOwnerless, entityId: expPreOwnerlessId } =
      await createRepoEntity(ctx, "expense", {
        name: "Pre-H ownerless item",
        cost: 18,
        date: "2020-07-01",
        costType: "materials",
        trade: "other",
      });

    // Post-H unbacked order on Member A's VendorAccount stays unknown funder,
    // and post-H ownerless standalone expense gets assumed_household beneficiary.
    const { output: purPostA } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: vaA.id,
      date: "2022-02-01",
      statedTotal: 50,
    });
    const { output: expPostA, entityId: expPostAId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Post-H Member A unbacked item",
        cost: 50,
        date: "2022-02-01",
        costType: "materials",
        trade: "other",
        purchaseId: purPostA.id,
      },
    );
    const { entityId: expPostOwnerlessId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Post-H ownerless item",
        cost: 12,
        date: "2022-02-05",
        costType: "materials",
        trade: "other",
      },
    );

    const rows = await loadExpenseAllocations(ctx.db, {
      expenseIds: [
        expPreAId,
        expPreBId,
        expPreCrossPaidId,
        expDeletedAcctId,
        expPreOwnerlessId,
        expPostAId,
        expPostOwnerlessId,
      ],
      includeFuture: true,
    });
    const rowFor = (id: string, role: "funder" | "beneficiary") =>
      rows.filter((r) => r.expenseId === id && r.role === role);

    expect(rowFor(expPreAId, "funder")).toEqual([
      expect.objectContaining({
        allocationKey: memberA.id,
        basis: "assumed_solo_purchaser",
        cents: 4_500n,
      }),
    ]);
    expect(rowFor(expPreBId, "funder")).toEqual([
      expect.objectContaining({
        allocationKey: memberB.id,
        basis: "assumed_solo_purchaser",
        cents: 3_000n,
      }),
    ]);
    expect(rowFor(expPreCrossPaidId, "funder")).toEqual([
      expect.objectContaining({
        allocationKey: memberB.id,
        basis: "derived_from_payment",
        cents: 2_500n,
      }),
    ]);
    expect(rowFor(expDeletedAcctId, "funder")).toEqual([
      expect.objectContaining({
        basis: "unknown",
        ledgerPartyId: null,
        cents: 2_200n,
      }),
    ]);
    expect(rowFor(expPreOwnerlessId, "beneficiary")).toEqual([
      expect.objectContaining({
        basis: "unknown",
        ledgerPartyId: null,
        cents: 1_800n,
      }),
    ]);
    expect(rowFor(expPostAId, "funder")).toEqual([
      expect.objectContaining({
        basis: "unknown",
        ledgerPartyId: null,
        cents: 5_000n,
      }),
    ]);
    expect(rowFor(expPostOwnerlessId, "beneficiary")).toEqual([
      expect.objectContaining({
        allocationKey: household.id,
        basis: "assumed_household",
        cents: 1_200n,
      }),
    ]);

    const ledger = await householdContributionLedger(ctx.db, {
      asOf: "2022-12-31",
    });
    expect(
      ledger.gaps.some(
        (g) =>
          g.code === "missing_funders" &&
          (g.targetIds.includes(expPreA.id) ||
            g.targetIds.includes(expPreB.id)),
      ),
    ).toBe(false);
    expect(
      ledger.gaps.some(
        (g) =>
          g.code === "missing_beneficiaries" &&
          g.targetIds.includes(expPreOwnerless.id),
      ),
    ).toBe(true);
    expect(
      ledger.gaps.some(
        (g) =>
          g.code === "missing_funders" && g.targetIds.includes(expPostA.id),
      ),
    ).toBe(true);

    const summary = await expenseAttributionSummary(ctx.db, expPreA.id);
    expect(summary.figure).toBe("Synthetic Solo Member A");

    const preAProvenance = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      expPreAId,
      { entityKind: "expense", entityId: expPreA.id },
      new Map(),
    );
    const soloFunderRole = preAProvenance.roles.find(
      (r) => r.role === "funder",
    );
    expect(soloFunderRole).toMatchObject({
      state: "resolved",
      tier: "derived_rule",
      layerKey: "policy",
      sourceRef: { entityKind: "purchase", entityId: purPreA.id },
    });
    const soloFunderFact = preAProvenance.facts.find((f) => f.id === "funder");
    expect(soloFunderFact?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          layerKey: "policy",
          status: "won",
          entityRef: { entityKind: "purchase", entityId: purPreA.id },
        }),
      ]),
    );
  });

  it("classifies verified cancelled and $0-billed discounted purchases as not_charged, preserves straddling invariants, and invalidates siblings", async () => {
    const { output: member } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Cancellation Member",
      kind: "member",
    });
    const { output: vendor } = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Merchant",
    });

    // 1. Verified cancelled Purchase straddling a year boundary (Dec 30 -> Jan 2).
    const { output: purCancelled } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date: "2020-12-30",
      statedTotal: 100,
    });
    const { output: expCancelOrig, entityId: expCancelOrigId } =
      await createRepoEntity(ctx, "expense", {
        name: "Cancelled item",
        cost: 100,
        date: "2020-12-30",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        purchaseId: purCancelled.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      });
    const { output: expCancelRev, entityId: expCancelRevId } =
      await createRepoEntity(ctx, "expense", {
        name: "Cancelled: Cancelled item",
        cost: -100,
        date: "2021-01-02",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        purchaseId: purCancelled.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      });
    await updatePurchase(
      ctx.db,
      purCancelled.id,
      {
        statedTotal: 0,
        lifecycleDisposition: "cancelled",
        cancellationOffsets: [
          { originalId: expCancelOrig.id, reversalId: expCancelRev.id },
        ],
      },
      ctx.actor,
    );

    const { id: cancelledProductId } = await insertFieldsFixture(
      ctx.db,
      "product",
      {
        name: "Synthetic measured cancellation item",
      },
    );
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productId" = ${cancelledProductId},
        "productQuantity" = CASE WHEN id = ${expCancelOrigId} THEN 1 ELSE -1 END,
        "productQuantityUnit" = ${productQuantityUnitSchema.enum.pound}
      WHERE id IN (${expCancelOrigId}, ${expCancelRevId})
    `);

    // 2. Verified $0-billed active discount Purchase (fee forgiveness).
    const { output: purDiscount } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date: "2022-03-01",
      statedTotal: 0,
    });
    const { output: expFee, entityId: expFeeId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Late fee",
        cost: 20,
        date: "2022-03-01",
        costType: "materials",
        trade: "other",
        lineKind: "fee",
        purchaseId: purDiscount.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      },
    );
    const { output: expDiscount, entityId: expDiscountId } =
      await createRepoEntity(ctx, "expense", {
        name: "Fee waiver discount",
        cost: -20,
        date: "2022-03-01",
        costType: "materials",
        trade: "other",
        lineKind: "discount",
        purchaseId: purDiscount.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      });

    // 3. Active $0-net Purchase with non-discount negative line must stay unknown.
    const { output: purAdHoc } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date: "2022-03-05",
      statedTotal: 0,
    });
    const { entityId: expAdHocPosId } = await createRepoEntity(ctx, "expense", {
      name: "Unlinked refund positive",
      cost: 30,
      date: "2022-03-05",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      purchaseId: purAdHoc.id,
      beneficiaries: [{ partyId: member.id, weight: 1 }],
    });
    const { entityId: expAdHocNegId } = await createRepoEntity(ctx, "expense", {
      name: "Unlinked refund negative",
      cost: -30,
      date: "2022-03-05",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      purchaseId: purAdHoc.id,
      beneficiaries: [{ partyId: member.id, weight: 1 }],
    });

    // 4. Contradictory explicit funder on one half of a cancelled pair keeps the
    // unattributed sibling flagged as unknown rather than hiding it as not_charged.
    const { output: purContradict } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date: "2022-04-01",
      statedTotal: 40,
    });
    const { output: expConOrig } = await createRepoEntity(ctx, "expense", {
      name: "Contradicted original",
      cost: 40,
      date: "2022-04-01",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      purchaseId: purContradict.id,
      funders: [{ partyId: member.id, weight: 1 }],
      beneficiaries: [{ partyId: member.id, weight: 1 }],
    });
    const { output: expConRev, entityId: expConRevId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Cancelled: Contradicted original",
        cost: -40,
        date: "2022-04-01",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        purchaseId: purContradict.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      },
    );
    await updatePurchase(
      ctx.db,
      purContradict.id,
      {
        statedTotal: 0,
        lifecycleDisposition: "cancelled",
        cancellationOffsets: [
          { originalId: expConOrig.id, reversalId: expConRev.id },
        ],
      },
      ctx.actor,
    );

    // 5. Active $0-net Purchase offset by a reimbursement-role discount must stay unknown.
    const { output: purReimb } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date: "2022-04-10",
      statedTotal: 0,
    });
    const { entityId: expReimbChargeId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Vendor charge before reimbursement",
        cost: 25,
        date: "2022-04-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        purchaseId: purReimb.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      },
    );
    const { entityId: expReimbCreditId } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Reimbursement discount credit",
        cost: -25,
        date: "2022-04-10",
        costType: "materials",
        trade: "other",
        lineKind: "discount",
        purchaseId: purReimb.id,
        beneficiaries: [{ partyId: member.id, weight: 1 }],
      },
    );
    await unwrapDb(ctx.db)
      .update(expense)
      .set({ economicRole: "reimbursement" })
      .where(eq(expense.id, expReimbCreditId));

    const allocs = await loadExpenseAllocations(ctx.db, {
      expenseIds: [
        expCancelOrigId,
        expCancelRevId,
        expFeeId,
        expDiscountId,
        expAdHocPosId,
        expAdHocNegId,
        expConRevId,
        expReimbChargeId,
        expReimbCreditId,
      ],
      includeFuture: true,
    });
    const funderBasis = (id: string) =>
      allocs.find((r) => r.expenseId === id && r.role === "funder")?.basis;

    expect(funderBasis(expCancelOrigId)).toBe("not_charged");
    expect(funderBasis(expCancelRevId)).toBe("not_charged");
    expect(funderBasis(expFeeId)).toBe("not_charged");
    expect(funderBasis(expDiscountId)).toBe("not_charged");
    expect(funderBasis(expAdHocPosId)).toBe("unknown");
    expect(funderBasis(expAdHocNegId)).toBe("unknown");
    expect(funderBasis(expConRevId)).toBe("unknown");
    expect(funderBasis(expReimbChargeId)).toBe("unknown");
    expect(funderBasis(expReimbCreditId)).toBe("unknown");

    // Date-window straddling check: January-only slice sees -$100 reversal with
    // exact accounting equation (funded + unattributed === expenseTotal) and 0 gap.
    const janSlice = await householdContributionLedger(ctx.db, {
      since: "2021-01-01",
      asOf: "2021-12-31",
    });
    expect(janSlice.checks.expenseTotal).toBe(-100);
    expect(janSlice.checks.fundedTotal).toBe(0);
    expect(janSlice.unattributed.funding).toBe(-100);
    expect(janSlice.gaps.some((g) => g.code === "missing_funders")).toBe(false);

    // Expense detail summary and provenance report "Not charged ($0 net)" as a
    // policy-derived outcome with the Purchase reference (never "Unrecorded").
    const cancelSummary = await expenseAttributionSummary(
      ctx.db,
      expCancelOrig.id,
    );
    expect(cancelSummary.figure).toBe("Not charged");

    const cancelProvenance = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      expCancelOrigId,
      { entityKind: "expense", entityId: expCancelOrig.id },
      new Map(),
    );
    const cancelFunderRole = cancelProvenance.roles.find(
      (r) => r.role === "funder",
    );
    expect(cancelFunderRole).toMatchObject({
      summary: "Not charged ($0 net)",
      state: "resolved",
      tier: "derived_rule",
      layerKey: "policy",
      sourceRef: { entityKind: "purchase", entityId: purCancelled.id },
    });
    const cancelFunderFact = cancelProvenance.facts.find(
      (f) => f.id === "funder",
    );
    expect(cancelFunderFact).toMatchObject({
      effectiveValue: "Not charged ($0 net)",
    });
    expect(cancelFunderFact?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          layerKey: "policy",
          value: "Not charged ($0 net)",
          status: "won",
          entityRef: { entityKind: "purchase", entityId: purCancelled.id },
        }),
      ]),
    );

    // Sibling invalidation: editing expDiscount breaks the $0 net on purDiscount,
    // so the untouched sibling expFee immediately flips from not_charged -> unknown.
    await updateExpense(ctx.db, expDiscount.id, { cost: -10 }, ctx.actor);
    const afterEdit = await loadExpenseAllocations(ctx.db, {
      expenseIds: [expFeeId, expDiscountId],
      includeFuture: true,
    });
    expect(
      afterEdit.find((r) => r.expenseId === expFeeId && r.role === "funder")
        ?.basis,
    ).toBe("unknown");
    const afterEditLedger = await householdContributionLedger(ctx.db, {
      since: "2022-03-01",
      asOf: "2022-03-02",
    });
    expect(
      afterEditLedger.gaps.some(
        (g) => g.code === "missing_funders" && g.targetIds.includes(expFee.id),
      ),
    ).toBe(true);

    // Materialize stored ExpenseContribution rows first so the UPDATE below
    // exercises dirty-column tracking for productQuantityUnit rather than
    // falling back to live recomputation because rows were absent.
    await refreshExpenseContributions(ctx.db, [
      expCancelOrigId,
      expCancelRevId,
    ]);
    await drainStoredDerived(ctx.db);

    await unwrapDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantityUnit" = ${productQuantityUnitSchema.enum.kilogram}
      WHERE id = ${expCancelRevId}
    `);
    const mismatchedUnits = await loadExpenseAllocations(ctx.db, {
      expenseIds: [expCancelOrigId, expCancelRevId],
      includeFuture: true,
    });
    expect(
      mismatchedUnits.filter((r) => r.role === "funder").map((r) => r.basis),
    ).toEqual(["unknown", "unknown"]);
  });

  it("splits one-sided transfers into actionable linkable pairs and aggregated single-account status", async () => {
    const [{ output: member }, { output: otherMember }, { output: household }] =
      await Promise.all([
        createLedgerParty(
          ctx.db,
          { name: "Alex", kind: "member", notes: null },
          ctx.actor,
        ),
        createLedgerParty(
          ctx.db,
          { name: "Blair", kind: "member", notes: null },
          ctx.actor,
        ),
        createLedgerParty(
          ctx.db,
          { name: "Household", kind: "household", notes: null },
          ctx.actor,
        ),
      ]);

    const [
      { output: alexChecking },
      { output: blairChecking },
      { output: sharedChecking },
    ] = await Promise.all([
      createRepoEntity(ctx, "financialAccount", {
        name: "Alex Checking",
        identity: { kind: "bank_account", accountType: "checking" },
        ledgerPartyId: member.id,
      }),
      createRepoEntity(ctx, "financialAccount", {
        name: "Blair Checking",
        identity: { kind: "bank_account", accountType: "checking" },
        ledgerPartyId: otherMember.id,
      }),
      createRepoEntity(ctx, "financialAccount", {
        name: "Shared Checking",
        identity: { kind: "bank_account", accountType: "checking" },
        ledgerPartyId: household.id,
      }),
    ]);

    // 1. Linkable one-sided transfer: shared inflow linked, Alex outflow unlinked 2 days earlier.
    const { output: linkableInflow } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -250,
        transactionDate: "2030-03-10",
        rawDescription: "Synthetic transfer from Alex",
      },
    );
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: alexChecking.id,
      kind: "account_transfer",
      status: "posted",
      amount: 250,
      transactionDate: "2030-03-08",
      rawDescription: "Synthetic transfer to Shared",
    });
    const { output: linkableTransfer } = await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 250,
        date: "2030-03-10",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [linkableInflow.id],
      },
      ctx.actor,
    );

    // 2. Single-account transfer with only ineligible candidates (wrong party, void, >5 days away, purchase kind).
    const { output: payrollInflow } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -400,
        transactionDate: "2030-03-15",
        rawDescription: "Synthetic direct deposit",
      },
    );
    await Promise.all([
      createRepoEntity(ctx, "financialTransaction", {
        accountId: blairChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 400,
        transactionDate: "2030-03-15",
        rawDescription: "Wrong party account",
      }),
      createRepoEntity(ctx, "financialTransaction", {
        accountId: alexChecking.id,
        kind: "account_transfer",
        status: "void",
        amount: 400,
        transactionDate: "2030-03-15",
        rawDescription: "Void transfer",
      }),
      createRepoEntity(ctx, "financialTransaction", {
        accountId: alexChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 400,
        transactionDate: "2030-03-22",
        rawDescription: "Outside 5-day window",
      }),
      createRepoEntity(ctx, "financialTransaction", {
        accountId: alexChecking.id,
        kind: "purchase",
        status: "posted",
        amount: 400,
        transactionDate: "2030-03-15",
        rawDescription: "Unbooked purchase, not a transfer",
      }),
    ]);
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 400,
        date: "2030-03-15",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [payrollInflow.id],
      },
      ctx.actor,
    );

    // 3. Earlier single-account transfer (used to verify aggregation and date-window scoping).
    const { output: olderSingleInflow } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -150,
        transactionDate: "2030-01-10",
        rawDescription: "Older direct deposit",
      },
    );
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 150,
        date: "2030-01-10",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [olderSingleInflow.id],
      },
      ctx.actor,
    );

    // 4. Two-sided transfer emits neither gap.
    const [{ output: pairedOut }, { output: pairedIn }] = await Promise.all([
      createRepoEntity(ctx, "financialTransaction", {
        accountId: alexChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: 100,
        transactionDate: "2030-03-12",
        rawDescription: "Paired out",
      }),
      createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedChecking.id,
        kind: "account_transfer",
        status: "posted",
        amount: -100,
        transactionDate: "2030-03-12",
        rawDescription: "Paired in",
      }),
    ]);
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: member.id,
        toPartyId: household.id,
        amount: 100,
        date: "2030-03-12",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [pairedOut.id, pairedIn.id],
      },
      ctx.actor,
    );

    const full = await householdContributionLedger(ctx.db, {
      asOf: "2030-03-31",
    });
    expect(
      full.gaps.filter((g) => g.code === "transfer_evidence_one_sided"),
    ).toEqual([
      {
        code: "transfer_evidence_one_sided",
        amount: 250,
        targetIds: [linkableTransfer.id],
        date: "2030-03-10",
      },
    ]);
    expect(
      full.gaps.filter((g) => g.code === "transfer_evidence_single_account"),
    ).toEqual([
      {
        code: "transfer_evidence_single_account",
        amount: 550,
        count: 2,
        targetIds: [],
      },
    ]);

    const marchOnly = await householdContributionLedger(ctx.db, {
      since: "2030-03-01",
      asOf: "2030-03-31",
    });
    expect(
      marchOnly.gaps.filter((g) => g.code === "transfer_evidence_one_sided"),
    ).toHaveLength(1);
    expect(
      marchOnly.gaps.filter(
        (g) => g.code === "transfer_evidence_single_account",
      ),
    ).toEqual([
      {
        code: "transfer_evidence_single_account",
        amount: 400,
        count: 1,
        targetIds: [],
      },
    ]);
  });

  it("suppresses unpriced_expense on purchases already accounted for while flagging genuinely unpriced expenses", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Unpriced itemization fixture",
    });
    const { output: vendor } = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Ticket Vendor",
    });

    // 1. Purchase whose priced allocation line covers 100% of statedTotal -> unpriced item line suppressed.
    const { output: coveredPurchase } = await createRepoEntity(
      ctx,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2030-04-10",
        statedTotal: 80,
      },
    );
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic ticket lump",
      cost: 80,
      date: "2030-04-10",
      costType: "services",
      trade: "other",
      lineBasis: "allocation",
      purchaseId: coveredPurchase.id,
      projectId: project.id,
    });
    const { output: coveredUnpriced } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic ticket itemization",
      cost: null,
      date: "2030-04-10",
      costType: "services",
      trade: "other",
      lineBasis: "item_line",
      purchaseId: coveredPurchase.id,
      projectId: project.id,
    });

    // 2. $0-total loyalty/free purchase -> unpriced line suppressed.
    const { output: zeroTotalPurchase } = await createRepoEntity(
      ctx,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2030-04-11",
        statedTotal: 0,
      },
    );
    const { output: zeroTotalUnpriced } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Synthetic loyalty upgrade",
        cost: null,
        date: "2030-04-11",
        costType: "services",
        trade: "other",
        purchaseId: zeroTotalPurchase.id,
        projectId: project.id,
      },
    );

    // 3. Partially priced purchase (statedTotal $100, priced sibling only $40) -> STILL flagged.
    const { output: partialPurchase } = await createRepoEntity(
      ctx,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2030-04-12",
        statedTotal: 100,
      },
    );
    await createRepoEntity(ctx, "expense", {
      name: "Priced part",
      cost: 40,
      date: "2030-04-12",
      costType: "services",
      trade: "other",
      purchaseId: partialPurchase.id,
      projectId: project.id,
    });
    const { output: partialUnpriced } = await createRepoEntity(ctx, "expense", {
      name: "Missing price part",
      cost: null,
      date: "2030-04-12",
      costType: "services",
      trade: "other",
      purchaseId: partialPurchase.id,
      projectId: project.id,
    });

    // 4. Standalone unpriced expense with no purchase -> STILL flagged.
    const { output: standaloneUnpriced } = await createRepoEntity(
      ctx,
      "expense",
      {
        name: "Standalone unpriced",
        cost: null,
        date: "2030-04-13",
        costType: "services",
        trade: "other",
        projectId: project.id,
      },
    );

    const [household, projectReport] = await Promise.all([
      householdContributionLedger(ctx.db, {
        since: "2030-04-01",
        asOf: "2030-04-30",
      }),
      projectContribution(ctx.db, {
        projectId: project.id,
        includeSubprojects: true,
      }),
    ]);

    const householdUnpricedIds = household.gaps
      .filter((g) => g.code === "unpriced_expense")
      .flatMap((g) => g.targetIds);
    expect(householdUnpricedIds).toContain(partialUnpriced.id);
    expect(householdUnpricedIds).toContain(standaloneUnpriced.id);
    expect(householdUnpricedIds).not.toContain(coveredUnpriced.id);
    expect(householdUnpricedIds).not.toContain(zeroTotalUnpriced.id);

    const projectUnpricedIds = projectReport.gaps
      .filter((g) => g.code === "unpriced_expense")
      .flatMap((g) => g.targetIds);
    expect(projectUnpricedIds).toContain(partialUnpriced.id);
    expect(projectUnpricedIds).toContain(standaloneUnpriced.id);
    expect(projectUnpricedIds).not.toContain(coveredUnpriced.id);
    expect(projectUnpricedIds).not.toContain(zeroTotalUnpriced.id);
  });
});
