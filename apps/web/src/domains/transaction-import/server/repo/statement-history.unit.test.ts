import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import type { ReconcileBankTransactionResult } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { promotableStatementOwner } from "~/domains/transaction-import/server/repo/source-observation-state";
import {
  applyHistoryHeads,
  emptyBookingTally,
  previewNeighborFlags,
  reevaluateAssumedBooking,
  scanHistoryPage,
  selectedAccountSql,
  tallyBooking,
  type AssumedBooking,
  type HistoryNeighbor,
} from "~/domains/transaction-import/server/repo/statement-history";

type Row = { shortcode: string; account: "A" | "B" };

const code = (n: number) => `STR-${String(n).padStart(4, "0")}`;

/** In-memory stand-in for the ordered `o.shortcode > after LIMIT n` read. */
function source(rows: Row[]) {
  const reads: number[] = [];
  const read = async (after: string | null, limit: number) => {
    reads.push(limit);
    return rows.filter((r) => !after || r.shortcode > after).slice(0, limit);
  };
  return { read, reads };
}

async function drain(rows: Row[], account: Row["account"] | null) {
  const { read } = source(rows);
  const pages: string[][] = [];
  let after: string | null = null;
  do {
    const page: string[] = [];
    ({ nextAfter: after } = await scanHistoryPage(
      read,
      (row) => {
        if (account && row.account !== account) return false;
        page.push(row.shortcode);
        return true;
      },
      after,
    ));
    pages.push(page);
  } while (after);
  return pages;
}

describe("scanHistoryPage", () => {
  it("drains a busy day of 250 rows in pages of 100 with an exact final cursor", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({
      shortcode: code(i),
      account: "A" as const,
    }));
    const pages = await drain(rows, null);
    expect(pages.map((p) => p.length)).toEqual([100, 100, 50]);
    expect(pages.flat()).toEqual(rows.map((r) => r.shortcode));
  });

  it("returns a null cursor when the page fills on the last row", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      shortcode: code(i),
      account: "A" as const,
    }));
    expect((await drain(rows, null)).map((p) => p.length)).toEqual([100, 100]);
  });

  it("fills a single-account page past rows from other accounts", async () => {
    // Other-account rows precede and interleave the target rows.
    const rows: Row[] = Array.from({ length: 300 }, (_, i) => ({
      shortcode: code(i),
      account: i < 30 || i % 7 === 0 ? "B" : "A",
    }));
    const pages = await drain(rows, "A");
    const expected = rows
      .filter((r) => r.account === "A")
      .map((r) => r.shortcode);
    expect(pages[0]).toHaveLength(100);
    expect(pages.flat()).toEqual(expected);
  });

  it("returns a cursor at the scan cap so other-account runs still progress", async () => {
    const rows: Row[] = Array.from({ length: 2400 }, (_, i) => ({
      shortcode: code(i),
      account: i < 2200 ? "B" : "A",
    }));
    const { read, reads } = source(rows);
    const first = await scanHistoryPage(read, (r) => r.account === "A", null);
    expect(first.nextAfter).toBe(code(1023));
    expect(reads.reduce((sum, n) => sum + n - 1, 0)).toBe(1024);
    const pages = await drain(rows, "A");
    expect(pages.flat()).toHaveLength(200);
  });
});

describe("applyHistoryHeads", () => {
  const accepted = (kind: "created" | "updated" | "attached") =>
    ({
      kind,
      sourceRecordId: "x",
      transactionId: "tx",
      transactionShortcode: "FTX-0000",
      needsPurchaseReconcile: true,
      ...(kind === "created"
        ? { transactionKind: "purchase", proofTier: "proven", signals: [] }
        : kind === "updated"
          ? { changed: true }
          : { rule: "one_to_one_copy" }),
    }) as ReconcileBankTransactionResult;

  it("accepts only heads the reconciler booked and counts every hold by reason", async () => {
    const outcomes: Record<string, ReconcileBankTransactionResult> = {
      h1: accepted("created"),
      h2: {
        kind: "needs_review",
        sourceRecordId: "x",
        reason: "Loan account binding requires review.",
      },
      h3: {
        kind: "needs_review",
        sourceRecordId: "x",
        reason: "unclassified_statement_kind",
      },
      h4: {
        kind: "ambiguous_duplicate",
        sourceRecordId: "x",
        candidateIds: [],
      },
      h5: { kind: "skipped", reason: "zero_amount" },
      h6: accepted("attached"),
      h7: accepted("updated"),
      h8: {
        kind: "needs_account",
        sourceRecordId: "x",
        clusterKey: "k",
        aliasKey: null,
      },
    };
    const purchases: string[] = [];
    const result = await applyHistoryHeads(
      Object.keys(outcomes),
      async (head) => outcomes[head]!,
      async (head) => {
        purchases.push(head);
      },
    );
    expect(result.acceptedHeads).toEqual(["h1", "h6", "h7"]);
    expect(purchases).toEqual(["h1", "h6", "h7"]);
    expect(result.skipped).toEqual({
      needs_review: 1,
      unclassified_statement_kind: 1,
      ambiguous_duplicate: 1,
      zero_amount: 1,
      needs_account: 1,
    });
  });
});

describe("previewNeighborFlags", () => {
  const head: HistoryNeighbor = {
    occurrenceId: "head",
    accountId: "acct",
    source: "monarch",
    date: "2026-03-10",
    amount: "1250",
  };
  const near = (over: Partial<HistoryNeighbor>): HistoryNeighbor => ({
    ...head,
    occurrenceId: "n",
    ...over,
  });

  it("counts a booked same-source neighbor within three days as a collision", () => {
    expect(previewNeighborFlags(head, [near({ date: "2026-03-12" })])).toEqual({
      selectionCollision: true,
      otherSourceWithin3Days: false,
      otherSourceBeyond3Days: false,
    });
  });

  it("flags cross-source neighbors across the selection boundary", () => {
    expect(
      previewNeighborFlags(head, [
        near({ occurrenceId: "a", source: "apple_card", date: "2026-03-07" }),
        near({ occurrenceId: "b", source: "mint", date: "2026-03-16" }),
      ]),
    ).toEqual({
      selectionCollision: true,
      otherSourceWithin3Days: true,
      otherSourceBeyond3Days: true,
    });
  });

  it("ignores itself, other accounts, other amounts and neighbors past seven days", () => {
    expect(
      previewNeighborFlags(head, [
        head,
        near({ accountId: "other" }),
        near({ amount: "1251" }),
        near({ source: "mint", date: "2026-03-18" }),
      ]),
    ).toEqual({
      selectionCollision: false,
      otherSourceWithin3Days: false,
      otherSourceBeyond3Days: false,
    });
  });
});

describe("selectedAccountSql", () => {
  const dialect = new PgDialect();
  const account = "00000000-0000-4000-8000-00000000d001";

  it("adds no predicate without a selected account", () => {
    expect(dialect.sqlToQuery(selectedAccountSql(null)).sql).toBe("");
  });

  it("pushes the stored account into SQL while keeping unresolved and member-assigned heads", () => {
    const query = dialect.sqlToQuery(selectedAccountSql(account));
    expect(query.sql).toContain('o."accountId" = $1::uuid');
    expect(query.sql).toContain('o."accountId" IS NULL');
    expect(query.sql).toContain("d.slot = 'accountId'");
    expect(query.params).toEqual([account, "assignment"]);
  });
});

describe("tallyBooking", () => {
  it("counts each booking's proof tier and the alerts and missing facts it raised", () => {
    const tally = emptyBookingTally();
    const card = (urgency: "alert" | "missing_fact") => ({
      dedupeKey: `synthetic:${urgency}`,
      kind: "world_anomaly" as const,
      urgency,
      clusterKey: "synthetic",
      prompt: "Synthetic card.",
      primaryEntity: "financialTransaction",
      primaryEntityId: "00000000-0000-4000-8000-00000000f001",
      primaryShortcode: "FTX-SYN01",
      actions: [],
    });
    const booking = (
      proofTier: "proven" | "assumed",
      signals: ReturnType<typeof card>[],
    ) => ({
      kind: "created" as const,
      sourceRecordId: "x",
      transactionId: "tx",
      transactionShortcode: "FTX-SYN01",
      transactionKind: "purchase" as const,
      proofTier,
      needsPurchaseReconcile: false,
      signals,
    });
    tallyBooking(tally, booking("proven", []));
    tallyBooking(
      tally,
      booking("assumed", [card("alert"), card("missing_fact")]),
    );
    expect(tally).toEqual({
      proofTierCounts: { member_pinned: 0, proven: 1, inferred: 0, assumed: 1 },
      alertsOpened: 1,
      missingFactsOpened: 1,
    });
  });
});

describe("reevaluateAssumedBooking", () => {
  const transit: AssumedBooking = {
    kind: "purchase",
    amount: 275n,
    accountKind: "credit_card",
    sourceCategory: "Public Transit",
    rawDescription: "SYNTHETIC TRANSIT TAP",
    merchant: "Synthetic Transit",
    hasKindDecision: false,
    hasDownstream: false,
    hasOpenAlert: false,
  };

  it("promotes a categorized charge a rule now proves", () => {
    expect(reevaluateAssumedBooking(transit)).toEqual({
      action: "promote",
      kind: "purchase",
    });
  });

  it("promotes a card refund under a spending category to its rule kind", () => {
    expect(
      reevaluateAssumedBooking({
        ...transit,
        kind: "other",
        amount: -4_200n,
        sourceCategory: "Clothing",
      }),
    ).toEqual({ action: "promote", kind: "refund" });
  });

  it("never re-kinds a booking with spending lines or a kind Decision", () => {
    const refund = {
      ...transit,
      kind: "other" as const,
      amount: -4_200n,
      sourceCategory: "Clothing",
    };
    expect(
      reevaluateAssumedBooking({ ...refund, hasDownstream: true }),
    ).toEqual({ action: "keep" });
    expect(
      reevaluateAssumedBooking({ ...transit, hasKindDecision: true }),
    ).toEqual({ action: "keep" });
    // Same kind with spending lines still promotes: nothing changes under them.
    expect(
      reevaluateAssumedBooking({ ...transit, hasDownstream: true }),
    ).toEqual({ action: "promote", kind: "purchase" });
  });

  it("quiets a large-inflow alert that no rule explains", () => {
    const deposit = {
      ...transit,
      kind: "other" as const,
      amount: -80_000n,
      accountKind: "bank_account" as const,
      sourceCategory: "Other",
      rawDescription: "SYNTHETIC DEPOSIT",
      merchant: null,
    };
    expect(
      reevaluateAssumedBooking({ ...deposit, hasOpenAlert: true }),
    ).toEqual({ action: "quiet" });
    expect(reevaluateAssumedBooking(deposit)).toEqual({ action: "keep" });
  });

  it("leaves a loan movement as booked", () => {
    expect(
      reevaluateAssumedBooking({
        ...transit,
        kind: "other",
        accountKind: "loan",
        sourceCategory: "Transfer",
      }),
    ).toEqual({ action: "keep" });
  });
});

describe("promotableStatementOwner", () => {
  const dialect = new PgDialect();

  it("matches open, ready booked occurrences with a posted head for effective-movement verification", () => {
    const query = dialect.sqlToQuery(promotableStatementOwner);
    expect(query.sql).toContain('o."acceptedTransactionId" IS NOT NULL');
    expect(query.sql).toContain('r."providerStatus" = $3');
    expect(query.sql).toContain('FROM "FinancialTransaction" ft');
    expect(query.sql).toContain("ft.status IN (");
    expect(query.sql).toContain("'expected'");
    expect(query.sql).toContain("'observed'");
    expect(query.sql).toContain("'pending'");
    expect(query.sql).not.toContain(
      'ft."amountMinor" = -r."providerAmountMinor"',
    );
    expect(query.params).toEqual(["open", "ready", "posted"]);
  });
});
