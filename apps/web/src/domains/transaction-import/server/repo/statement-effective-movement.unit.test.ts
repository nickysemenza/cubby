import { moneyToMinor } from "@cubby/schemas/values/money";
import { describe, expect, it } from "vite-plus/test";

import { statementEffectiveMovement } from "~/domains/transaction-import/server/policy/statement-effective-movement";

describe("statement effective movement", () => {
  it("projects loan classes independently of provider sign", () => {
    const loan = {
      providerVendorNames: ["Example Lender", "Example Alias"],
      proven: true,
    };
    const cases = [
      [" INTEREST ON ESC ", -12, "escrow_interest", -1200n],
      ["Escrow interest", 12, "escrow_interest", -1200n],
      ["Escrow refund", -12, "escrow_refund", -1200n],
      ["Automatic payment", 12, "loan_payment", -1200n],
      ["PAYMENT", 1, "loan_payment", -100n],
      ["COUNTY TAX PMT", 1, "escrow_disbursement", 100n],
      ["Example Alias", -12, "loan_payment", -1200n],
      ["County tax", -12, "escrow_disbursement", 1200n],
      ["Homeowners insurance disbursement", 12, "escrow_disbursement", 1200n],
      ["payment county tax", -12, "loan_unknown", 1200n],
      ["generic refund", -12, "loan_unknown", 1200n],
      ["payment", 0, "loan_unknown", 0n],
      ["Example Lender loan servicing", -12, "loan_unknown", 1200n],
    ] as const;
    expect(
      cases.map(([description, providerAmount]) => {
        const result = statementEffectiveMovement({
          providerAmountMinor: moneyToMinor(providerAmount),
          description,
          merchant: null,
          loan,
        });
        return [
          result.movementClass,
          result.effectiveAmountMinor,
          Boolean(result.reviewReason),
        ];
      }),
    ).toEqual(
      cases.map(([, , movementClass, amountMinor]) => [
        movementClass,
        amountMinor,
        movementClass === "loan_unknown",
      ]),
    );
    expect(
      statementEffectiveMovement({
        providerAmountMinor: -1200n,
        description: "payment",
        merchant: null,
        loan: null,
      }).effectiveAmountMinor,
    ).toBe(1200n);
    expect(
      statementEffectiveMovement({
        providerAmountMinor: 10000n,
        description: "Example deposit",
        merchant: null,
        loan: { providerVendorNames: [], proven: false },
      }),
    ).toMatchObject({
      movementClass: "loan_unknown",
      effectiveAmountMinor: -10000n,
    });
  });

  it("falls back to merchant when description is empty or whitespace", () => {
    const loan = {
      providerVendorNames: ["Example Lender"],
      proven: true,
    };
    expect(
      statementEffectiveMovement({
        providerAmountMinor: -150000n,
        description: "",
        merchant: "Payment",
        loan,
      }),
    ).toMatchObject({
      movementClass: "loan_payment",
      effectiveAmountMinor: -150000n,
      reviewReason: null,
    });
    expect(
      statementEffectiveMovement({
        providerAmountMinor: 2500n,
        description: "   ",
        merchant: "Escrow refund",
        loan,
      }),
    ).toMatchObject({
      movementClass: "escrow_refund",
      effectiveAmountMinor: -2500n,
      reviewReason: null,
    });
  });
});
