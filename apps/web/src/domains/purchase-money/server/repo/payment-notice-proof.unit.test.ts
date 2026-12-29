import type { EmailId, UserId, VendorId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { financialTransaction } from "~/server/db/retained-tables";

import { provePaymentNotice } from "./payment-notice-proof";

const EMAIL_ID = "11111111-1111-4111-8111-111111111111" as EmailId;
const VENDOR_ID = "22222222-2222-4222-8222-222222222222" as VendorId;
const CARD_ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const BANK_ACCOUNT_ID = "44444444-4444-4444-8444-444444444444";
const CARD_TX_ID = "55555555-5555-4555-8555-555555555555";
const FUNDING_TX_ID = "66666666-6666-4666-8666-666666666666";
const CLAIM_DECISION_ID = "77777777-7777-4777-8777-777777777777";
const USER_ID = "user-example" as UserId;

function statementText(input: unknown): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object" && "text" in input) {
    return String(input.text);
  }
  return "";
}

function statementValues(input: unknown, fallback?: unknown): unknown[] {
  if (
    input &&
    typeof input === "object" &&
    "values" in input &&
    Array.isArray(input.values)
  ) {
    return input.values;
  }
  return Array.isArray(fallback) ? fallback : [];
}

function makePaymentNoticeDb(claimedRows: unknown[][], namedPending = false) {
  const executed: Array<{ text: string; values: unknown[] }> = [];
  let txSelectCount = 0;

  const query = vi.fn(async (input: unknown, params?: unknown) => {
    const text = statementText(input);
    const values = statementValues(input, params);
    executed.push({ text, values });

    // 1. Issuer FinancialAccount lookup
    if (
      text.includes('from "FinancialAccount"') &&
      !text.includes('from "FinancialTransaction"')
    ) {
      return {
        command: "SELECT",
        rowCount: 1,
        oid: 0,
        fields: [],
        rows: [
          [
            CARD_ACCOUNT_ID,
            "FA-CARD01",
            VENDOR_ID,
            { kind: "credit_card", network: "visa" },
            [{ last4: "4242", validFrom: null, validTo: null }],
            [],
          ],
        ],
      };
    }

    // 2. FinancialTransaction lookups: card leg, funding leg, otherCard check
    if (text.includes('from "FinancialTransaction"')) {
      const named = namedPending && values.includes("FT-PENDING");
      if (!named) txSelectCount += 1;
      if (named || txSelectCount === 1) {
        const columns = Object.keys(getTableColumns(financialTransaction));
        const row = [
          ...columns.map((col) => {
            switch (col) {
              case "id":
                return named
                  ? "88888888-8888-4888-8888-888888888888"
                  : CARD_TX_ID;
              case "shortcode":
                return named ? "FT-PENDING" : "FT-CARD01";
              case "accountId":
                return CARD_ACCOUNT_ID;
              case "kind":
                return "credit_card_payment";
              case "status":
                return named ? "pending" : "posted";
              case "amount":
                return "-12500";
              case "transactionDate":
              case "postedDate":
                return "2026-10-05";
              default:
                return null;
            }
          }),
          named ? { kind: "credit_card" } : true,
        ];
        return {
          command: "SELECT",
          rowCount: 1,
          oid: 0,
          fields: [],
          rows: [row],
        };
      }
      if (txSelectCount === 2) {
        // Matched funding leg
        return {
          command: "SELECT",
          rowCount: 1,
          oid: 0,
          fields: [],
          rows: [
            [
              FUNDING_TX_ID,
              "FT-BANK01",
              BANK_ACCOUNT_ID,
              { kind: "bank_account" },
              "12500",
              "posted",
              "credit_card_payment",
              "2026-10-05",
              true,
            ],
          ],
        };
      }
      // 3rd FinancialTransaction query: otherCard check -> none
      return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
    }

    // 3. Identity distinct-pair Decision check -> none
    if (
      text.includes('from "Decision"') &&
      !text.includes('"EmailFinancialAssociation"')
    ) {
      return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
    }

    // 4. Scoped EmailFinancialAssociation claim check
    if (text.includes('"EmailFinancialAssociation"')) {
      return {
        command: "SELECT",
        rowCount: claimedRows.length,
        oid: 0,
        fields: [],
        rows: claimedRows,
      };
    }

    return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
  });

  const pool = fromPartial<pg.Pool>({ query });
  const client = drizzle({ client: pool });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, executed };
}

describe("provePaymentNotice scoped financial-association claim check", () => {
  const event = {
    kind: "card_repayment" as const,
    sourceAccountLabel: "Example Visa ending in 4242",
    providerEventId: null,
    occurredOn: "2026-10-05",
    counterpartyLabel: null,
    amount: { minor: 12_500, currency: "USD" as const },
  };

  it("scopes the EmailFinancialAssociation query by transactionId and fundingTransactionId before returning matched", async () => {
    const { db, executed } = makePaymentNoticeDb([]);
    const result = await provePaymentNotice(
      db,
      EMAIL_ID,
      [{ id: VENDOR_ID, shortcode: "VN-EXAMP1" }],
      event,
      USER_ID,
      null,
    );

    expect(result.status).toBe("matched");
    const claimQuery = executed.find((entry) =>
      entry.text.includes('"EmailFinancialAssociation"'),
    );
    expect(claimQuery).toBeDefined();
    expect(claimQuery!.text).toMatch(
      /AND \(\(d\.value->>'transactionId'\)::uuid = ANY\(\$\d+::uuid\[\]\) OR \(d\.value->>'fundingTransactionId'\)::uuid=\$\d+::uuid\)/u,
    );
    expect(
      claimQuery!.text.indexOf(`(d.value->>'transactionId')::uuid = ANY(`),
    ).toBeLessThan(claimQuery!.text.indexOf("NOT EXISTS"));
    expect(claimQuery!.values).toContain(`{${CARD_TX_ID},${FUNDING_TX_ID}}`);
    expect(claimQuery!.values).toContain(FUNDING_TX_ID);
    expect(claimQuery!.values).toContain(EMAIL_ID);
  });

  it("waits for a named pending payment when a different payment has posted", async () => {
    const { db } = makePaymentNoticeDb([], true);
    const result = await provePaymentNotice(
      db,
      EMAIL_ID,
      [{ id: VENDOR_ID, shortcode: "VN-EXAMP1" }],
      event,
      USER_ID,
      "FT-PENDING",
    );

    expect(result.status).toBe("waiting");
  });

  it("refuses when another email already evidences the card or funding transaction", async () => {
    const { db } = makePaymentNoticeDb([[CLAIM_DECISION_ID]]);
    const result = await provePaymentNotice(
      db,
      EMAIL_ID,
      [{ id: VENDOR_ID, shortcode: "VN-EXAMP1" }],
      event,
      USER_ID,
      null,
    );

    expect(result).toEqual({
      status: "refused",
      reason: "Another payment notice already evidences this transaction.",
    });
  });
});
