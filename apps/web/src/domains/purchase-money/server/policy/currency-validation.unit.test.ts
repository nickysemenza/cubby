import { foreignCurrencyCode } from "@cubby/schemas/money";
import {
  importExtractionAgentInput,
  normalizeImportExtractionModelOutput,
} from "@cubby/schemas/purchase-import";
import {
  isIso4217FiatCurrency,
  isSupportedForeignCurrency,
  normalizeIso4217Currency,
  supportedForeignCurrencies,
} from "@cubby/schemas/values/money";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { foreignExpenseOriginSql } from "~/domains/purchase-money/server/repo/writer-policy";

describe("ISO-4217 fiat currency validation", () => {
  it("accepts real fiat codes and rejects loyalty units and non-fiat codes", () => {
    expect(isIso4217FiatCurrency("USD")).toBe(true);
    expect(isIso4217FiatCurrency("EUR")).toBe(true);
    expect(isIso4217FiatCurrency("JPY")).toBe(true);
    expect(isIso4217FiatCurrency("CAD")).toBe(true);
    expect(isIso4217FiatCurrency("UGC")).toBe(false);
    expect(isIso4217FiatCurrency("PTS")).toBe(false);
    expect(isIso4217FiatCurrency("XAU")).toBe(false);
    expect(isIso4217FiatCurrency("XTS")).toBe(false);
    expect(isIso4217FiatCurrency("XXX")).toBe(false);
    expect(isIso4217FiatCurrency(null)).toBe(false);

    expect(isSupportedForeignCurrency("USD")).toBe(false);
    expect(isSupportedForeignCurrency("EUR")).toBe(true);
    expect(isSupportedForeignCurrency("UGC")).toBe(false);
    expect(normalizeIso4217Currency(" eur ")).toBe("EUR");
    expect(normalizeIso4217Currency("UGC")).toBeNull();
  });

  it("rejects non-fiat codes in foreignCurrencyCode and agent extraction input", () => {
    expect(foreignCurrencyCode.safeParse("EUR").success).toBe(true);
    expect(foreignCurrencyCode.safeParse("UGC").success).toBe(false);
    expect(foreignCurrencyCode.safeParse("USD").success).toBe(false);

    const parsed = importExtractionAgentInput.safeParse({
      status: "ready",
      candidate: {
        orderId: "SYN-1001",
        orderedAt: "2026-01-15",
        merchant: "Example Air",
        currency: "UGC",
        printedGrandTotal: 0,
        sourceReferences: {
          orderId: "SYN-1001",
          orderedAt: "2026-01-15",
          printedGrandTotal: "Total: 80.00 UGC",
        },
        lines: [
          {
            title: "Upgrade certificate",
            amount: 0,
            lineKind: "principal",
            quote: "Upgrade certificate 80.00 UGC",
          },
        ],
        payments: [],
      },
    });
    expect(parsed.success).toBe(false);
  });

  it("downgrades model outputs with non-fiat currency codes to missing_currency", () => {
    const normalized = normalizeImportExtractionModelOutput({
      status: "ready",
      reason: null,
      detail: null,
      candidate: {
        orderId: "SYN-1002",
        orderedAt: "2026-01-15",
        merchant: "Example Air",
        currency: "UGC",
        printedGrandTotal: 0,
        lines: [
          {
            title: "Upgrade certificate",
            amount: 0,
            lineKind: "principal",
            costType: null,
            quantity: null,
            productUrl: null,
            imageUrl: null,
            sku: null,
            seller: null,
            brand: null,
            model: null,
          },
        ],
        payments: [],
        shipments: [],
      },
    });
    expect(normalized).toMatchObject({
      status: "needs_review",
      reason: "missing_currency",
      candidate: { currency: null },
    });
  });

  it("scopes foreignExpenseOriginSql to supported ISO-4217 foreign codes", () => {
    const query = new PgDialect().sqlToQuery(
      sql`SELECT ${foreignExpenseOriginSql(sql`"Expense".id`)}`,
    );
    expect(supportedForeignCurrencies()).toContain("EUR");
    expect(supportedForeignCurrencies()).not.toContain("UGC");
    expect(supportedForeignCurrencies()).not.toContain("USD");
    expect(query.sql).toContain("= ANY(");
  });
});
