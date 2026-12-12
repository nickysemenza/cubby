import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import type { StatementLoanAccount } from "~/server/domains/transaction-import/policy/statement-effective-movement";

import { statementProvesLoanEscrow } from "./financial-booking";

const loan = {
  id: "00000000-0000-4000-8000-00000000c001",
  deletedAt: null,
  identity: { kind: "loan" },
  ledgerParty: { kind: "household", deletedAt: null },
  sourceAliases: [
    {
      source: "example-bank",
      alias: "Example Mortgage",
      externalAccountId: null,
    },
  ],
  vendorName: "Example Lender",
  vendorAliases: [],
} as unknown as StatementLoanAccount;

const row = (rawDescription: string, providerAmount: bigint) => ({
  source: "example-bank",
  accountDescriptor: "Example Mortgage",
  providerAccountId: null,
  providerData: null,
  providerAmount,
  rawDescription,
  merchant: null,
  sourceCategory: null,
});

describe("statementProvesLoanEscrow", () => {
  it("authorizes a property-tax disbursement on a verified household loan", () => {
    expect(
      statementProvesLoanEscrow([row("COUNTY TAX PMT", -250_000n)], loan, [
        loan,
      ]),
    ).toBe(true);
    expect(
      statementProvesLoanEscrow(
        [row("Homeowners insurance disbursement", -90_000n)],
        loan,
        [loan],
      ),
    ).toBe(true);
  });

  it("refuses regular loan payments and unclassified loan withdrawals", () => {
    expect(
      statementProvesLoanEscrow([row("Automatic payment", 180_000n)], loan, [
        loan,
      ]),
    ).toBe(false);
    expect(
      statementProvesLoanEscrow(
        [row("Example Lender loan servicing", -4_000n)],
        loan,
        [loan],
      ),
    ).toBe(false);
  });

  it("refuses escrow text when the source/account binding is not verified", () => {
    const twin: StatementLoanAccount = {
      ...loan,
      id: parseEntityId(
        "financialAccount",
        "00000000-0000-4000-8000-00000000c002",
      ),
    };
    // Two loans share the alias, so the binding is `loan_unknown`.
    expect(
      statementProvesLoanEscrow([row("COUNTY TAX PMT", -250_000n)], loan, [
        loan,
        twin,
      ]),
    ).toBe(false);
  });
});
