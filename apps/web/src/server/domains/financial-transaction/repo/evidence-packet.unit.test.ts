import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import type { Database } from "~/server/db/database";

import {
  EVIDENCE_SAMPLE_ROWS,
  loadClusterEvidencePacket,
  proveFromEvidencePacket,
  type ClusterEvidencePacket,
} from "./evidence-packet";

const row = (
  shortcode: string,
  date: string,
  amountMinor: bigint,
  merchant: string | null = "Maple Lane Cafe",
) => ({
  shortcode,
  date,
  amountMinor,
  merchant,
  rawDescription: merchant ? `SQ *${merchant.toUpperCase()} 0042` : null,
  sourceCategory: null,
  source: "synthetic-bank",
});

function packet(
  overrides: Partial<ClusterEvidencePacket> = {},
): ClusterEvidencePacket {
  return {
    clusterKey: "cluster-1",
    accountShortcode: "FAC-CARD1",
    accountKind: "credit_card",
    accountName: "Synthetic Card",
    direction: "outflow",
    rowCount: 1,
    totalAmountMinor: 5_000n,
    sampleRows: [row("STR-0001", "2026-03-10", 5_000n)],
    oppositeAccountTransfers: [],
    priorMerchantPurchases: [],
    matchingEmails: [],
    matchingOrders: [],
    merchantHistory: {
      priorBookedCount: 0,
      distinctKinds: [],
      trailingMedianMinor: null,
      priorSeriesCount: 0,
    },
    ...overrides,
  };
}

const leg = (
  transactionId: string,
  accountKind: string,
  date: string,
  amountMinor: bigint,
) => ({
  transactionId,
  transactionShortcode: `FTX-${transactionId.toUpperCase()}`,
  accountShortcode: `FAC-${accountKind.slice(0, 4).toUpperCase()}`,
  accountKind,
  date,
  amountMinor,
  merchant: null,
});

describe("proveFromEvidencePacket", () => {
  it("proves a card payment from an exact opposite leg on a funding account", () => {
    const proof = proveFromEvidencePacket(
      packet({
        direction: "inflow",
        sampleRows: [row("STR-0001", "2026-03-10", -42_000n, null)],
        oppositeAccountTransfers: [
          leg("leg1", "bank_account", "2026-03-09", 42_000n),
        ],
      }),
    );
    expect(proof).toMatchObject({
      kind: "proven",
      transactionKind: "credit_card_payment",
      citedRecordIds: ["leg1"],
    });
  });

  it("proves a payment-app cash-out as an account transfer", () => {
    const proof = proveFromEvidencePacket(
      packet({
        accountKind: "stored_value",
        sampleRows: [row("STR-0001", "2026-03-10", 12_500n, null)],
        oppositeAccountTransfers: [
          leg("leg1", "bank_account", "2026-03-12", -12_500n),
        ],
      }),
    );
    expect(proof?.transactionKind).toBe("account_transfer");
  });

  it("never proves a cluster from one coincidental leg", () => {
    const proof = proveFromEvidencePacket(
      packet({
        accountKind: "bank_account",
        sampleRows: [
          row("STR-0001", "2026-03-10", 2_500n),
          row("STR-0002", "2026-04-10", 2_500n),
        ],
        oppositeAccountTransfers: [
          leg("leg1", "credit_card", "2026-03-10", -2_500n),
        ],
      }),
    );
    expect(proof).toBeNull();
  });

  it("ignores legs outside the posting window or with the same sign", () => {
    const proof = proveFromEvidencePacket(
      packet({
        sampleRows: [row("STR-0001", "2026-03-10", 5_000n)],
        oppositeAccountTransfers: [
          leg("late", "bank_account", "2026-03-20", -5_000n),
          leg("same", "bank_account", "2026-03-10", 5_000n),
        ],
      }),
    );
    expect(proof).toBeNull();
  });

  it("proves an exact refund of an earlier same-merchant purchase", () => {
    const proof = proveFromEvidencePacket(
      packet({
        accountKind: "bank_account",
        direction: "inflow",
        sampleRows: [row("STR-0001", "2026-03-10", -3_000n)],
        priorMerchantPurchases: [
          {
            transactionId: "buy1",
            transactionShortcode: "FTX-BUY1",
            date: "2026-02-01",
            amountMinor: 3_000n,
            merchant: "Maple  Lane Cafe",
          },
        ],
      }),
    );
    expect(proof).toMatchObject({
      transactionKind: "refund",
      citedRecordIds: ["buy1"],
    });
  });

  it("accepts a partial refund only on a credit card", () => {
    const partial = (accountKind: string) =>
      proveFromEvidencePacket(
        packet({
          accountKind,
          direction: "inflow",
          sampleRows: [row("STR-0001", "2026-03-10", -1_000n)],
          priorMerchantPurchases: [
            {
              transactionId: "buy1",
              transactionShortcode: "FTX-BUY1",
              date: "2026-03-01",
              amountMinor: 4_000n,
              merchant: "Maple Lane Cafe",
            },
          ],
        }),
      );
    expect(partial("credit_card")?.transactionKind).toBe("refund");
    expect(partial("bank_account")).toBeNull();
  });

  it("does not call an inflow a refund of another merchant or a stale purchase", () => {
    const proof = proveFromEvidencePacket(
      packet({
        direction: "inflow",
        sampleRows: [row("STR-0001", "2026-08-10", -3_000n)],
        priorMerchantPurchases: [
          {
            transactionId: "other",
            transactionShortcode: "FTX-OTHER",
            date: "2026-08-01",
            amountMinor: 3_000n,
            merchant: "Cedar Hardware",
          },
          {
            transactionId: "stale",
            transactionShortcode: "FTX-STALE",
            date: "2026-01-01",
            amountMinor: 3_000n,
            merchant: "Maple Lane Cafe",
          },
        ],
      }),
    );
    expect(proof).toBeNull();
  });

  it("proves a unanimous merchant history of at least three bookings", () => {
    const history = (distinctKinds: string[], priorBookedCount = 5) =>
      proveFromEvidencePacket(
        packet({
          direction: "inflow",
          sampleRows: [row("STR-0001", "2026-03-10", -9_900n, "Market Payout")],
          merchantHistory: {
            priorBookedCount,
            distinctKinds,
            trailingMedianMinor: 9_000n,
            priorSeriesCount: 4,
          },
        }),
      );
    expect(history(["income"])).toMatchObject({
      transactionKind: "income",
      citedRecordIds: [],
    });
    expect(history(["income", "refund"])).toBeNull();
    expect(history(["income"], 2)).toBeNull();
    expect(history(["not_a_kind"])).toBeNull();
  });
});

describe("loadClusterEvidencePacket", () => {
  const dialect = new PgDialect();

  function fakeDb(responses: Record<string, unknown[]>) {
    const queries: string[] = [];
    const db = {
      rollback() {
        throw new Error("rollback");
      },
      async execute(query: SQL) {
        const text = dialect.sqlToQuery(query).sql;
        queries.push(text);
        const route = text.includes('"SourceOrderObservation"')
          ? "orders"
          : text.includes('FROM "Email"')
            ? "emails"
            : text.includes('"priorBookedCount"')
              ? "history"
              : text.includes('"sameAccount"')
                ? "purchases"
                : "legs";
        return { rows: responses[route] ?? [] };
      },
    };
    // SAFETY: the loader reaches the database only through `execute`.
    return { db: db as unknown as Database, queries };
  }

  const rows = Array.from({ length: 25 }, (_, index) => ({
    id: `row-${index}`,
    shortcode: `STR-${String(index).padStart(4, "0")}`,
    statementDate: `2026-03-${String(index + 1).padStart(2, "0")}`,
    amountMinor: -2_000n,
    merchant: "Maple Lane Cafe",
    rawDescription: "SQ *MAPLE LANE CAFE 0042",
    sourceCategory: null,
    source: "synthetic-bank",
  }));

  it("samples the cluster, filters legs to real opposites, and reads at most five queries", async () => {
    const { db, queries } = fakeDb({
      legs: [
        {
          transactionId: "leg1",
          transactionShortcode: "FTX-LEG1",
          accountShortcode: "FAC-BANK1",
          accountKind: "bank_account",
          date: "2026-03-02",
          amountMinor: "2000",
          merchant: null,
        },
        {
          transactionId: "leg2",
          transactionShortcode: "FTX-LEG2",
          accountShortcode: "FAC-BANK1",
          accountKind: "bank_account",
          date: "2026-03-02",
          amountMinor: "-2000",
          merchant: null,
        },
      ],
      purchases: [
        {
          transactionId: "buy1",
          transactionShortcode: "FTX-BUY1",
          date: "2026-02-20",
          amountMinor: "2000",
          merchant: "Maple Lane Cafe",
          sameAccount: true,
        },
        {
          transactionId: "late",
          transactionShortcode: "FTX-LATE",
          date: "2026-04-20",
          amountMinor: "2000",
          merchant: "Maple Lane Cafe",
          sameAccount: true,
        },
      ],
      history: [
        {
          priorBookedCount: 4,
          distinctKinds: ["refund"],
          trailingMedianMinor: "2000",
          priorSeriesCount: 3,
        },
      ],
      emails: [
        {
          shortcode: "EML-0001",
          sentAt: new Date("2026-03-03T12:00:00Z"),
          sender: "Maple Lane Cafe <receipts@example.test>",
          subject: "Your refund of $20.00",
          classification: "related",
        },
      ],
      orders: [
        {
          shortcode: "PUR-0001",
          orderedAt: "2026-02-28",
          grandTotalMinor: "2000",
          vendorName: "Maple Lane Cafe",
        },
      ],
    });
    const result = await loadClusterEvidencePacket(db, {
      clusterKey: "cluster-1",
      accountId: "00000000-0000-4000-8000-000000000001",
      accountShortcode: "FAC-CARD1",
      accountKind: "credit_card",
      accountName: "Synthetic Card",
      direction: "inflow",
      rows,
    });

    expect(queries).toHaveLength(5);
    expect(result.rowCount).toBe(25);
    expect(result.totalAmountMinor).toBe(-50_000n);
    expect(result.sampleRows).toHaveLength(EVIDENCE_SAMPLE_ROWS);
    expect(result.sampleRows[0]?.shortcode).toBe("STR-0000");
    expect(result.sampleRows.at(-1)?.shortcode).toBe("STR-0024");
    expect(
      result.oppositeAccountTransfers.map((found) => found.transactionId),
    ).toEqual(["leg1"]);
    expect(
      result.priorMerchantPurchases.map((found) => found.transactionId),
    ).toEqual(["buy1"]);
    expect(result.merchantHistory).toEqual({
      priorBookedCount: 4,
      distinctKinds: ["refund"],
      trailingMedianMinor: 2_000n,
      priorSeriesCount: 3,
    });
    expect(result.matchingEmails[0]?.sentAt).toBe("2026-03-03T12:00:00.000Z");
    expect(result.matchingOrders[0]?.grandTotalMinor).toBe(2_000n);
    for (const text of queries) expect(text).toMatch(/"deletedAt" is null/iu);
  });

  it("skips the refund probe for outflows and every query for an empty cluster", async () => {
    const outflow = fakeDb({});
    await loadClusterEvidencePacket(outflow.db, {
      clusterKey: "cluster-2",
      accountId: "00000000-0000-4000-8000-000000000001",
      accountShortcode: "FAC-CARD1",
      accountKind: "credit_card",
      accountName: "Synthetic Card",
      direction: "outflow",
      rows: rows
        .slice(0, 3)
        .map((found) => ({ ...found, amountMinor: 2_000n })),
    });
    expect(outflow.queries.some((text) => text.includes('"sameAccount"'))).toBe(
      false,
    );
    expect(outflow.queries).toHaveLength(4);

    const empty = fakeDb({});
    const result = await loadClusterEvidencePacket(empty.db, {
      clusterKey: "cluster-3",
      accountId: "00000000-0000-4000-8000-000000000001",
      accountShortcode: "FAC-CARD1",
      accountKind: "credit_card",
      accountName: "Synthetic Card",
      direction: "outflow",
      rows: [],
    });
    expect(empty.queries).toEqual([]);
    expect(result.rowCount).toBe(0);
  });
});
