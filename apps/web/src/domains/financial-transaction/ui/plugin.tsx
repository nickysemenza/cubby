import { lazy, Suspense } from "react";
import type { UseFormReturn } from "react-hook-form";

import {
  receiptInvestigationActions,
  receiptInvestigationHeaderAction,
} from "~/domains/browser-companion/ui/receipt-investigation";
import { financialTransactionDetailFields } from "~/domains/finance/ui/detail-field-renderers";
import type { FinancialTransactionFormValues } from "~/domains/finance/ui/financial-transaction-form";
import { financialTransactionListRenderers } from "~/domains/finance/ui/list-renderers";
import { detailSlot, named } from "~/domains/plugin-helpers";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { categorySummaryListRenderer } from "~/entity/display/list-renderers/spending-category-summary";
import type { EntityEditorFieldsProps } from "~/entity/editing/editor-presentations";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const FinancialTransactionFormFields = lazy(() =>
  named(
    import("~/domains/finance/ui/financial-transaction-form"),
    "FinancialTransactionFormFields",
  ),
);

function FinancialTransactionEditorFields({
  form,
  record,
  error,
  onConflictResolved,
  onSaveBlockedChange,
}: EntityEditorFieldsProps) {
  // SAFETY: FinancialTransactionEditorFields is only registered for financialTransaction forms.
  const transactionForm =
    form as unknown as UseFormReturn<FinancialTransactionFormValues>;
  return (
    <Suspense fallback={null}>
      <FinancialTransactionFormFields
        form={transactionForm}
        mode={record ? "edit" : "create"}
        error={error}
        onConflictResolved={onConflictResolved}
        onSaveBlockedChange={onSaveBlockedChange}
      />
    </Suspense>
  );
}

export const plugin = defineEntityWebPlugin("financialTransaction")({
  headerAction: receiptInvestigationHeaderAction("financialTransaction"),
  entityActions: receiptInvestigationActions("financialTransaction"),
  detailSlots: {
    booking: detailSlot<"financialTransaction">(() =>
      named(
        import("~/domains/finance/ui/transaction-booking"),
        "TransactionBooking",
      ),
    ),
  },
  detailFieldRenderers: {
    "spending-category-summary": implemented(
      financialTransactionDetailFields["spending-category-summary"],
    ),
    "financial-transaction-vendor-inference": implemented(
      financialTransactionDetailFields[
        "financial-transaction-vendor-inference"
      ],
    ),
    "likely-purchaser": implemented(
      financialTransactionDetailFields["likely-purchaser"],
    ),
    "financial-transaction-allocations": implemented(
      financialTransactionDetailFields["financial-transaction-allocations"],
    ),
  },
  listRenderers: {
    "possible-vendor": implemented(
      financialTransactionListRenderers["possible-vendor"],
    ),
    "likely-purchaser": implemented(
      financialTransactionListRenderers["likely-purchaser"],
    ),
    "spending-category-summary": implemented<
      ListRenderer<"financialTransaction">
    >(categorySummaryListRenderer),
  },
  editorFields: FinancialTransactionEditorFields,
});
