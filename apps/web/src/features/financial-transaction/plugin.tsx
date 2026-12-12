import { lazy, Suspense } from "react";
import type { UseFormReturn } from "react-hook-form";
import { z } from "zod";

import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { categorySummaryListRenderer } from "~/entity/display/list-renderers/spending-category-summary";
import type { EntityEditorFieldsProps } from "~/entity/editing/editor-presentations";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { financialTransactionDetailFields } from "../finance/detail-field-renderers";
import type { FinancialTransactionFormValues } from "../finance/financial-transaction-form";
import { financialTransactionListRenderers } from "../finance/list-renderers";
import { named } from "../plugin-helpers";

const FinancialTransactionFormFields = lazy(() =>
  named(
    import("../finance/financial-transaction-form"),
    "FinancialTransactionFormFields",
  ),
);

function FinancialTransactionEditorFields({
  form,
  record,
}: EntityEditorFieldsProps) {
  const transactionForm = z
    .custom<UseFormReturn<FinancialTransactionFormValues>>()
    .parse(form);
  return (
    <Suspense fallback={null}>
      <FinancialTransactionFormFields
        form={transactionForm}
        mode={record ? "edit" : "create"}
      />
    </Suspense>
  );
}

export const plugin = defineEntityWebPlugin("financialTransaction")({
  detailFieldRenderers: {
    "spending-category-summary": implemented(
      financialTransactionDetailFields["spending-category-summary"],
    ),
    "financial-transaction-vendor-inference": implemented(
      financialTransactionDetailFields[
        "financial-transaction-vendor-inference"
      ],
    ),
    "financial-transaction-allocations": implemented(
      financialTransactionDetailFields["financial-transaction-allocations"],
    ),
  },
  listRenderers: {
    "possible-vendor": implemented(
      financialTransactionListRenderers["possible-vendor"],
    ),
    "spending-category-summary": implemented<
      ListRenderer<"financialTransaction">
    >((helper) => categorySummaryListRenderer(helper)),
  },
  editorFields: FinancialTransactionEditorFields,
});
