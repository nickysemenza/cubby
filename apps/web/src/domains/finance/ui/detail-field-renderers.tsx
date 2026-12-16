import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { lazy, Suspense } from "react";

import { PossibleVendor } from "~/domains/finance/ui/possible-vendor";
import {
  EntityRefLink,
  EntityFilterLink,
} from "~/entity/components/entity-ref-link";
import type { EntityDetailFieldRenderers } from "~/entity/display/detail-field-renderers/index";
import { renderSpendingCategorySummary } from "~/entity/display/detail-field-renderers/spending-category-summary";
import { formatCurrency } from "~/lib/number-format";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const FinancialBookingCorrectionReview = lazy(() =>
  import("~/domains/finance/ui/financial-booking-correction-review").then(
    (m) => ({ default: m.FinancialBookingCorrectionReview }),
  ),
);
const FinancialBookingReview = lazy(() =>
  import("~/domains/finance/ui/financial-booking-review").then((m) => ({
    default: m.FinancialBookingReview,
  })),
);

export const financialTransactionDetailFields = {
  "spending-category-summary": (transaction) => {
    const effectiveTransactionSpendingCategorySummary = fieldValueOf(
      transaction.fields.spendingCategorySummary,
    );
    return {
      value: renderSpendingCategorySummary(
        effectiveTransactionSpendingCategorySummary,
        true,
      ),
    };
  },
  "financial-transaction-vendor-inference": (transaction) => {
    const effectiveTransactionVendorInference = fieldValueOf(
      transaction.fields.vendorInference,
    );
    return {
      value:
        effectiveTransactionVendorInference?.status === "suggested" ||
        effectiveTransactionVendorInference?.status === "ambiguous" ? (
          <PossibleVendor inference={effectiveTransactionVendorInference} />
        ) : undefined,
    };
  },
  // One card line can settle several Purchases, so this shows the
  // allocation set rather than the single derived mirror — which is NULL
  // precisely when the answer is interesting.
  "financial-transaction-allocations": (transaction) => ({
    fullWidth: true,
    label: transaction.allocations.length > 1 ? "Settles" : "Purchase",
    value:
      transaction.allocations.length === 0 ? (
        <Suspense fallback={null}>
          <FinancialBookingReview transaction={transaction} />
        </Suspense>
      ) : (
        <Stack gap="tight">
          <Suspense fallback={null}>
            <FinancialBookingCorrectionReview transaction={transaction} />
          </Suspense>
          {transaction.allocations.map((allocation) => (
            <Row key={allocation.purchaseId} justify="between" gap="sm" wrap>
              <Row align="center" gap="tight" className="max-w-full min-w-0">
                <EntityRefLink entity="purchase" id={allocation.purchaseId} />
                <EntityFilterLink
                  to="/financial-transactions"
                  search={{ purchaseId: allocation.purchaseId }}
                  label={`Show all transactions allocated to ${allocation.purchaseId}`}
                />
              </Row>
              {transaction.allocations.length > 1 ? (
                <span className="font-mono tabular-nums">
                  {formatCurrency(allocation.amount)}
                </span>
              ) : null}
            </Row>
          ))}
        </Stack>
      ),
  }),
} satisfies EntityDetailFieldRenderers<"financialTransaction">;
