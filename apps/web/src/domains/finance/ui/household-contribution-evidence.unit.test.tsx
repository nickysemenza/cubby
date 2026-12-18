import type {
  HouseholdContributionLedgerOut,
  HouseholdContributionTerm,
  HouseholdContributionTermEvidenceOut,
} from "@cubby/schemas/household-contribution";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  ContributionTermEvidenceTable,
  PartyEquationBreakdown,
} from "./household-contribution-evidence";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

const ALEX_PARTY = {
  id: parseShortcodeFor("ledgerParty", "LPY-A234"),
  kind: "member" as const,
  name: "Alex",
};

const BLAIR_PARTY = {
  id: parseShortcodeFor("ledgerParty", "LPY-B234"),
  kind: "member" as const,
  name: "Blair",
};

const SYNTHETIC_PARTY_ROW: HouseholdContributionLedgerOut["parties"][number] = {
  party: ALEX_PARTY,
  initiallyOutlaid: 160,
  transfersSent: 25.5,
  transfersReceived: 45.75,
  internalMoves: { count: 1, amount: 200 },
  netContribution: 139.75,
  consumed: 50.25,
  position: 89.5,
};

const FUNDED_EVIDENCE: HouseholdContributionTermEvidenceOut = {
  party: ALEX_PARTY,
  term: "funded",
  since: "2030-01-01",
  asOf: "2030-03-31",
  totalCents: 16000,
  totalAmount: 160,
  rowCount: 2,
  distinctRecordCount: 2,
  offset: 0,
  limit: 50,
  hasMore: false,
  rows: [
    {
      kind: "expense",
      expenseId: parseShortcodeFor("expense", "EXP-2A3B"),
      expenseName: "Flight paid for Blair",
      date: "2030-02-10",
      allocatedCents: 10000,
      allocatedAmount: 100,
      expenseTotalCents: 10000,
      expenseTotal: 100,
      isSplit: false,
      basis: "recorded",
      purchaseId: parseShortcodeFor("purchase", "PUR-2A3B"),
      purchaseLabel: "Synthetic Airline",
    },
    {
      kind: "expense",
      expenseId: parseShortcodeFor("expense", "EXP-4C5D"),
      expenseName: "Shared groceries",
      date: "2030-02-15",
      allocatedCents: 6000,
      allocatedAmount: 60,
      expenseTotalCents: 10000,
      expenseTotal: 100,
      isSplit: true,
      basis: "derived_from_payment",
      purchaseId: null,
      purchaseLabel: null,
    },
  ],
};

const CONSUMED_EVIDENCE: HouseholdContributionTermEvidenceOut = {
  party: ALEX_PARTY,
  term: "consumed",
  since: "2030-01-01",
  asOf: "2030-03-31",
  totalCents: 5025,
  totalAmount: 50.25,
  rowCount: 2,
  distinctRecordCount: 2,
  offset: 0,
  limit: 50,
  hasMore: false,
  rows: [
    {
      kind: "expense",
      expenseId: parseShortcodeFor("expense", "EXP-6E7F"),
      expenseName: "Dinner paid by Blair",
      date: "2030-02-16",
      allocatedCents: 7575,
      allocatedAmount: 75.75,
      expenseTotalCents: 15150,
      expenseTotal: 151.5,
      isSplit: true,
      basis: "recorded",
      purchaseId: null,
      purchaseLabel: null,
    },
    {
      kind: "expense",
      expenseId: parseShortcodeFor("expense", "EXP-8G9H"),
      expenseName: "Credit adjustment",
      date: "2030-02-20",
      allocatedCents: -2550,
      allocatedAmount: -25.5,
      expenseTotalCents: -2550,
      expenseTotal: -25.5,
      isSplit: false,
      basis: "recorded",
      purchaseId: null,
      purchaseLabel: null,
    },
  ],
};

const SENT_EVIDENCE: HouseholdContributionTermEvidenceOut = {
  party: ALEX_PARTY,
  term: "transfers_sent",
  since: "2030-01-01",
  asOf: "2030-03-31",
  totalCents: 2550,
  totalAmount: 25.5,
  rowCount: 1,
  distinctRecordCount: 1,
  offset: 0,
  limit: 50,
  hasMore: false,
  rows: [
    {
      kind: "transfer",
      transferId: parseShortcodeFor("ledgerTransfer", "LTR-2A3B"),
      date: "2030-02-17",
      amountCents: 2550,
      amount: 25.5,
      fromParty: ALEX_PARTY,
      toParty: BLAIR_PARTY,
      counterparty: BLAIR_PARTY,
      notes: "Utilities split",
      evidenceCount: 2,
    },
  ],
};

const RECEIVED_EVIDENCE: HouseholdContributionTermEvidenceOut = {
  party: ALEX_PARTY,
  term: "transfers_received",
  since: "2030-01-01",
  asOf: "2030-03-31",
  totalCents: 4575,
  totalAmount: 45.75,
  rowCount: 1,
  distinctRecordCount: 1,
  offset: 0,
  limit: 50,
  hasMore: false,
  rows: [
    {
      kind: "transfer",
      transferId: parseShortcodeFor("ledgerTransfer", "LTR-4C5D"),
      date: "2030-02-18",
      amountCents: 4575,
      amount: 45.75,
      fromParty: BLAIR_PARTY,
      toParty: ALEX_PARTY,
      counterparty: BLAIR_PARTY,
      notes: "Trip reimbursement",
      evidenceCount: 1,
    },
  ],
};

const EVIDENCE_BY_TERM: Record<
  HouseholdContributionTerm,
  HouseholdContributionTermEvidenceOut
> = {
  funded: FUNDED_EVIDENCE,
  consumed: CONSUMED_EVIDENCE,
  transfers_sent: SENT_EVIDENCE,
  transfers_received: RECEIVED_EVIDENCE,
};

describe("ContributionTermEvidenceTable", () => {
  it("renders expense splits, exact cents, record links, and reconciliation badge", () => {
    harness = createBrowserTestHarness();
    const onLoadMore = vi.fn();

    render(
      <ContributionTermEvidenceTable
        evidence={{ ...FUNDED_EVIDENCE, hasMore: true, rowCount: 4 }}
        expectedAmountCents={16000}
        onLoadMore={onLoadMore}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Alex · Initial funding")).toBeVisible();
    expect(screen.getByText("Reconciles")).toBeVisible();
    expect(screen.getByText("Flight paid for Blair")).toBeVisible();
    expect(screen.getByText("Shared groceries")).toBeVisible();
    expect(screen.getByText("Split")).toBeVisible();
    expect(screen.getByText("$60.00")).toBeVisible();
    expect(screen.getAllByText("$160.00").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("renders transfer evidence with counterparty links and one-sided warning", () => {
    harness = createBrowserTestHarness();

    render(
      <ContributionTermEvidenceTable
        evidence={RECEIVED_EVIDENCE}
        expectedAmountCents={4575}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Alex · Transfers received")).toBeVisible();
    expect(screen.getByText("Trip reimbursement")).toBeVisible();
    expect(screen.getByText("Blair")).toBeVisible();
    expect(screen.getByText("1 leg")).toBeVisible();
    expect(screen.getAllByText("$45.75").length).toBeGreaterThanOrEqual(1);
  });
});

describe("PartyEquationBreakdown role-scoped term drills", () => {
  it("opens distinct role-scoped evidence tables for funded, consumed, sent, and received terms", () => {
    harness = createBrowserTestHarness();
    const window = { since: "2030-01-01", asOf: "2030-03-31" };

    render(
      <PartyEquationBreakdown
        row={SYNTHETIC_PARTY_ROW}
        since={window.since}
        asOf={window.asOf}
        renderEvidence={({ term, expectedAmountCents, onClose }) => (
          <ContributionTermEvidenceTable
            evidence={EVIDENCE_BY_TERM[term]}
            expectedAmountCents={expectedAmountCents}
            onClose={onClose}
          />
        )}
      />,
      { wrapper: harness.wrapper },
    );

    // 1. Open Funded evidence: shows funded expenses, NOT consumed expenses.
    fireEvent.click(screen.getByRole("button", { name: "Funded evidence ›" }));
    expect(screen.getByText("Alex · Initial funding")).toBeVisible();
    expect(screen.getByText("Flight paid for Blair")).toBeVisible();
    expect(screen.queryByText("Dinner paid by Blair")).toBeNull();

    // 2. Switch to Consumed evidence: shows consumed expenses, NOT funded expenses.
    fireEvent.click(
      screen.getByRole("button", { name: "Consumed evidence ›" }),
    );
    expect(screen.getByText("Alex · Consumption")).toBeVisible();
    expect(screen.getByText("Dinner paid by Blair")).toBeVisible();
    expect(screen.getByText("Credit adjustment")).toBeVisible();
    expect(screen.queryByText("Flight paid for Blair")).toBeNull();

    // 3. Switch to Sent transfers.
    fireEvent.click(screen.getByRole("button", { name: "Sent transfers ›" }));
    expect(screen.getByText("Alex · Transfers sent")).toBeVisible();
    expect(screen.getByText("Utilities split")).toBeVisible();

    // 4. Switch to Received transfers.
    fireEvent.click(
      screen.getByRole("button", { name: "Received transfers ›" }),
    );
    expect(screen.getByText("Alex · Transfers received")).toBeVisible();
    expect(screen.getByText("Trip reimbursement")).toBeVisible();

    // 5. Hide closes the evidence panel.
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText("Alex · Transfers received")).toBeNull();
  });
});
