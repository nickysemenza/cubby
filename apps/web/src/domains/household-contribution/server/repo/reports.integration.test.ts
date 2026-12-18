import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";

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
});
