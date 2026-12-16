import { screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { renderWithEditorMetadata as render } from "#web/tests/editor-metadata.fixtures.ts";

import {
  FinancialSettlementStatus,
  financialTransactionCaptureRequestForPurchase,
} from "./financial-settlement";
import { ReconciliationStatus } from "./purchase-reconciliation";

describe("purchase reconciliation statuses", () => {
  it("renders a posted-refund-explained difference neutrally", () => {
    render(
      <ReconciliationStatus
        purchase={{
          statedTotal: 326.36,
          expenseTotal: 199.26,
          unpricedExpenseCount: 0,
          financialReconciliation: { postedRefundTotal: -127.1 },
        }}
      />,
    );

    const label = screen.getByText("Refund-adjusted -$127.10");
    const pill = label.closest("[data-enum-role]");
    expect(pill).toHaveAttribute("data-enum-role", "status");
    // A done stage: StateBadge's unfilled positive treatment, never the
    // filled Needs you pill.
    expect(pill).toHaveClass("text-positive");
    expect(pill).not.toHaveClass("bg-signal");
  });

  it("reserves the warning tone and Needs review label for unexplained gaps", () => {
    render(
      <ReconciliationStatus
        purchase={{
          statedTotal: 326.36,
          expenseTotal: 199.26,
          unpricedExpenseCount: 0,
          financialReconciliation: { postedRefundTotal: 0 },
        }}
      />,
    );

    const label = screen.getByText("Needs review -$127.10");
    expect(label.closest("[data-enum-role]")).toHaveClass("bg-signal");
  });

  it("keeps a matched financial settlement quiet", () => {
    render(
      <FinancialSettlementStatus
        purchase={fromPartial<
          Parameters<typeof FinancialSettlementStatus>[0]["purchase"]
        >({
          fields: {
            financialReconciliation: {
              result: {
                kind: "live",
                decision: {
                  outcome: {
                    kind: "value",
                    value: { status: "match", transactionCount: 2 },
                  },
                },
              },
            },
          },
        })}
      />,
    );

    // "Settled", not the raw `match` enum this status used to interpolate.
    const label = screen.getByText("Settled · 2");
    const pill = label.closest("[data-enum-role]");
    expect(pill).toHaveClass("text-positive");
    expect(pill).not.toHaveClass("bg-signal");
  });

  it("pre-associates a new settlement transaction with its purchase", () => {
    expect(financialTransactionCaptureRequestForPurchase("PUR-2345")).toEqual(
      expect.objectContaining({
        entity: "financialTransaction",
        operation: "create",
        seed: { purchaseId: "PUR-2345" },
      }),
    );
  });
});
