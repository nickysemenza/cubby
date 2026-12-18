import { describe, expect, it } from "vite-plus/test";

import { renderWhereSql } from "~/server/testing/mock-db";

import { relatedObservationsWhere } from "./financial-convergence";

const TX_ID = "00000000-0000-4000-8000-00000000a001";

describe("relatedObservationsWhere", () => {
  it("scopes converge to observations that could settle the target charge", () => {
    const where = renderWhereSql(
      relatedObservationsWhere(TX_ID, {
        amountMinor: 4_200n,
        date: "2026-03-10",
      }),
    );
    // Bound to a Purchase this transaction funds…
    expect(where).toContain('FROM "FinancialTransactionAllocation" allocation');
    expect(where).toContain('allocation."transactionId" = $1');
    // …or ordered within ±14 days for exactly the charged amount…
    expect(where).toContain("BETWEEN $2::date - 14 AND $3::date + 14");
    expect(where).toContain("printedGrandTotal");
    expect(where).toContain("= $4::numeric");
    // …or matching an individual payment leg (anchored to chargedAt / shipment date ±3 days or orderedAt ±14 days).
    expect(where).toContain("jsonb_array_elements");
    expect(where).toContain("'payments'");
    expect(where).toContain("chargedAt");
    expect(where).toContain("- 3 AND");
    expect(where).toContain("'shipments'");
    expect(where).toContain("'observations'");
  });

  it("matches only funded Purchases when the charge has no date", () => {
    const where = renderWhereSql(
      relatedObservationsWhere(TX_ID, { amountMinor: -4_200n, date: null }),
    );
    expect(where).toContain('FROM "FinancialTransactionAllocation" allocation');
    expect(where).not.toContain("orderedAt");
    expect(where).not.toContain("'payments'");
  });
});
