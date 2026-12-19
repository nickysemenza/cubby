import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";

import {
  householdContributionLedger,
  householdContributionTermEvidence,
} from "./reports";

describe("householdContributionTermEvidence", () => {
  const ctx = withTestDb("mcp");

  it("returns role-scoped expense and transfer evidence with splits, credits, date windows, and exact ledger reconciliation", async () => {
    const { output: alex } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member",
    });
    const { output: blair } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Blair",
      kind: "member",
    });
    const { output: casey } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Casey",
      kind: "guest",
    });

    // 1. Differing funder (Alex) and beneficiary (Blair) inside window.
    const { output: alexForBlair } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic ticket paid by Alex for Blair",
      cost: 100,
      date: "2030-02-10",
      costType: "materials",
      trade: "other",
      funders: [{ partyId: alex.id, weight: 1 }],
      beneficiaries: [{ partyId: blair.id, weight: 1 }],
    });

    // 2. Split expense with largest-remainder rounding ($100 / 3 = $33.34, $33.33, $33.33)
    //    and 60/40 funding split between Alex and Blair.
    const { output: sharedDinner } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic three-way split dinner",
      cost: 100,
      date: "2030-02-15",
      costType: "materials",
      trade: "other",
      funders: [
        { partyId: alex.id, weight: 3 },
        { partyId: blair.id, weight: 2 },
      ],
      beneficiaries: [
        { partyId: alex.id, weight: 1 },
        { partyId: blair.id, weight: 1 },
        { partyId: casey.id, weight: 1 },
      ],
    });

    // 3. Negative credit/refund funded by Blair, consumed by Alex.
    const { output: refundExpense } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic credit refund",
      cost: -25.5,
      date: "2030-02-20",
      costType: "materials",
      trade: "other",
      funders: [{ partyId: blair.id, weight: 1 }],
      beneficiaries: [{ partyId: alex.id, weight: 1 }],
    });

    // 4. Future expense inside window: must be excluded from household ledger & evidence.
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic future commitment",
      cost: 500,
      date: "2030-02-25",
      costType: "materials",
      trade: "other",
      future: true,
      funders: [{ partyId: alex.id, weight: 1 }],
      beneficiaries: [{ partyId: alex.id, weight: 1 }],
    });

    // 5. Out-of-window expenses (before since and after asOf).
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic pre-window expense",
      cost: 77,
      date: "2029-12-15",
      costType: "materials",
      trade: "other",
      funders: [{ partyId: alex.id, weight: 1 }],
      beneficiaries: [{ partyId: alex.id, weight: 1 }],
    });
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic post-window expense",
      cost: 88,
      date: "2030-04-01",
      costType: "materials",
      trade: "other",
      funders: [{ partyId: blair.id, weight: 1 }],
      beneficiaries: [{ partyId: blair.id, weight: 1 }],
    });

    // 6. Transfers: one in-window Blair -> Alex, one internal move Alex -> Alex, one pre-window.
    const inWindowTransfer = await createLedgerTransfer(
      ctx.db,
      {
        date: "2030-02-18",
        fromPartyId: blair.id,
        toPartyId: alex.id,
        amount: 45.75,
        notes: "Synthetic settlement transfer",
        evidenceTransactionIds: [],
        sourceClaims: [],
      },
      ctx.actor,
    );
    await createLedgerTransfer(
      ctx.db,
      {
        date: "2030-02-19",
        fromPartyId: alex.id,
        toPartyId: alex.id,
        amount: 200,
        notes: "Synthetic internal move",
        evidenceTransactionIds: [],
        sourceClaims: [],
      },
      ctx.actor,
    );
    await createLedgerTransfer(
      ctx.db,
      {
        date: "2029-12-20",
        fromPartyId: blair.id,
        toPartyId: alex.id,
        amount: 10,
        notes: "Synthetic pre-window transfer",
        evidenceTransactionIds: [],
        sourceClaims: [],
      },
      ctx.actor,
    );

    const window = { since: "2030-01-01", asOf: "2030-03-31" };
    const evidenceWindow = { ...window, limit: 200, offset: 0 };
    const ledger = await householdContributionLedger(ctx.db, window);
    expect(ledger.parties.map((p) => p.party.id)).not.toContain(casey.id);
    await expect(
      householdContributionTermEvidence(ctx.db, {
        partyId: casey.id,
        term: "consumed",
        ...evidenceWindow,
      }),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Check differing funder vs beneficiary for Alex and Blair.
    const [alexFunded, alexConsumed, blairFunded, blairConsumed] =
      await Promise.all([
        householdContributionTermEvidence(ctx.db, {
          partyId: alex.id,
          term: "funded",
          ...evidenceWindow,
        }),
        householdContributionTermEvidence(ctx.db, {
          partyId: alex.id,
          term: "consumed",
          ...evidenceWindow,
        }),
        householdContributionTermEvidence(ctx.db, {
          partyId: blair.id,
          term: "funded",
          ...evidenceWindow,
        }),
        householdContributionTermEvidence(ctx.db, {
          partyId: blair.id,
          term: "consumed",
          ...evidenceWindow,
        }),
      ]);

    // Alex funded alexForBlair ($100) + 60% of sharedDinner ($60) = $160.00.
    expect(alexFunded.totalCents).toBe(16000);
    expect(
      alexFunded.rows.map((r) => (r.kind === "expense" ? r.expenseId : "")),
    ).toEqual([sharedDinner.id, alexForBlair.id]);
    expect(alexFunded.rows[0]).toMatchObject({
      kind: "expense",
      expenseId: sharedDinner.id,
      allocatedCents: 6000,
      expenseTotalCents: 10000,
      isSplit: true,
      basis: "recorded",
    });
    expect(alexFunded.rows[1]).toMatchObject({
      kind: "expense",
      expenseId: alexForBlair.id,
      allocatedCents: 10000,
      expenseTotalCents: 10000,
      isSplit: false,
    });

    // Alex consumed ONLY refundExpense (-$25.50) + 1/3 of sharedDinner (NOT alexForBlair!).
    expect(
      alexConsumed.rows.map((r) => (r.kind === "expense" ? r.expenseId : "")),
    ).toEqual([refundExpense.id, sharedDinner.id]);
    expect(alexConsumed.rows[0]).toMatchObject({
      kind: "expense",
      expenseId: refundExpense.id,
      allocatedCents: -2550,
      expenseTotalCents: -2550,
      isSplit: false,
    });

    // Blair funded refundExpense (-$25.50) + 40% of sharedDinner ($40) = $14.50 (NOT alexForBlair!).
    expect(blairFunded.totalCents).toBe(1450);
    expect(
      blairFunded.rows.map((r) => (r.kind === "expense" ? r.expenseId : "")),
    ).toEqual([refundExpense.id, sharedDinner.id]);

    // Blair consumed alexForBlair ($100) + 1/3 of sharedDinner (NOT refundExpense!).
    expect(
      blairConsumed.rows.map((r) => (r.kind === "expense" ? r.expenseId : "")),
    ).toEqual([sharedDinner.id, alexForBlair.id]);

    // Check transfers: internal move excluded, pre-window transfer excluded.
    const [alexSent, alexReceived, blairSent, blairReceived] =
      await Promise.all([
        householdContributionTermEvidence(ctx.db, {
          partyId: alex.id,
          term: "transfers_sent",
          ...evidenceWindow,
        }),
        householdContributionTermEvidence(ctx.db, {
          partyId: alex.id,
          term: "transfers_received",
          ...evidenceWindow,
        }),
        householdContributionTermEvidence(ctx.db, {
          partyId: blair.id,
          term: "transfers_sent",
          ...evidenceWindow,
        }),
        householdContributionTermEvidence(ctx.db, {
          partyId: blair.id,
          term: "transfers_received",
          ...evidenceWindow,
        }),
      ]);

    expect(alexSent.rows).toEqual([]);
    expect(alexSent.totalCents).toBe(0);
    expect(alexReceived.totalCents).toBe(4575);
    expect(alexReceived.rows).toMatchObject([
      {
        kind: "transfer",
        transferId: inWindowTransfer.output.id,
        amountCents: 4575,
        counterparty: { id: blair.id, name: "Synthetic Blair" },
        notes: "Synthetic settlement transfer",
      },
    ]);
    expect(blairSent.totalCents).toBe(4575);
    expect(blairSent.rows).toMatchObject([
      {
        kind: "transfer",
        transferId: inWindowTransfer.output.id,
        amountCents: 4575,
        counterparty: { id: alex.id, name: "Synthetic Alex" },
      },
    ]);
    expect(blairReceived.rows).toEqual([]);
    expect(blairReceived.totalCents).toBe(0);

    // Exact cent-for-cent reconciliation across ALL parties and ALL four terms.
    for (const partyRow of ledger.parties) {
      const checks = [
        ["funded", Math.round(partyRow.initiallyOutlaid * 100)],
        ["consumed", Math.round(partyRow.consumed * 100)],
        ["transfers_sent", Math.round(partyRow.transfersSent * 100)],
        ["transfers_received", Math.round(partyRow.transfersReceived * 100)],
      ] as const;
      for (const [term, expectedCents] of checks) {
        const evidence = await householdContributionTermEvidence(ctx.db, {
          partyId: partyRow.party.id,
          term,
          ...evidenceWindow,
        });
        expect(evidence.totalCents).toBe(expectedCents);
        const rowSum = evidence.rows.reduce(
          (acc, row) =>
            acc +
            (row.kind === "expense" ? row.allocatedCents : row.amountCents),
          0,
        );
        expect(rowSum).toBe(expectedCents);
      }
    }

    // Pagination preserves authoritative totalCents across all matching rows.
    const paged = await householdContributionTermEvidence(ctx.db, {
      partyId: alex.id,
      term: "funded",
      ...window,
      limit: 1,
      offset: 0,
    });
    expect(paged.rows).toHaveLength(1);
    expect(paged.rowCount).toBe(2);
    expect(paged.distinctRecordCount).toBe(2);
    expect(paged.hasMore).toBe(true);
    expect(paged.totalCents).toBe(16000);

    // Rejects inverted date ranges.
    await expect(
      householdContributionTermEvidence(ctx.db, {
        partyId: alex.id,
        term: "funded",
        since: "2030-05-01",
        asOf: "2030-03-31",
        limit: 200,
        offset: 0,
      }),
    ).rejects.toMatchObject({ reason: "INVALID_INPUT" });
  });
});
