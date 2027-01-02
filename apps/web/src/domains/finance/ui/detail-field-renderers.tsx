import { fieldValueOf } from "@cubby/schemas/field-envelope";

import {
  LikelyPurchaser,
  readLikelyPurchaserFields,
} from "~/domains/finance/ui/likely-purchaser";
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
  "likely-purchaser": (transaction) => {
    const { partyId, certainty, basis, label } = readLikelyPurchaserFields(
      transaction.fields,
    );
    if (partyId === null && (!label || label.trim().length === 0)) {
      return { value: undefined };
    }
    return {
      value: (
        <LikelyPurchaser
          partyId={partyId}
          certainty={certainty}
          basis={basis}
          label={label}
        />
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
    label: transaction.allocations.length > 1 ? "Settles" : "Purchase",
    value:
      transaction.allocations.length === 0 ? undefined : (
        <Stack gap="tight">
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
