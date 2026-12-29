import {
  type MerchantVendorInference,
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { FormProvider, type UseFormReturn, useWatch } from "react-hook-form";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { EditMode } from "~/entity/editing/entity-field-presentation";
import {
  EntityPrimitiveFields,
  renderIntentField,
  requiredFieldModel,
} from "~/entity/editing/entity-primitive-fields";
import { PickerField } from "~/entity/forms/picker-field";
import { useEntityMetadata } from "~/entity/metadata";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { financialTransaction } from "~/integrations/tanstack-query/generated/domains/financialTransaction.gen";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const AccountSearch = referenceEntitySearch("financialAccount");
const PurchaseSearch = referenceEntitySearch("purchase");
const SpendingCategorySearch = referenceEntitySearch("spendingCategory");

export const financialTransactionFormSchema = z
  .object({
    accountId: z.string().min(1, "Account shortcode is required"),
    purchaseId: z.string(),
    spendingCategoryId: z.string().nullable(),
    itemizationExpectation: itemizationExpectation.nullable(),
    kind: financialTransactionKind,
    status: financialTransactionStatus,
    amount: z
      .number()
      .finite()
      .refine((amount) => amount !== 0, "Amount must be non-zero"),
    transactionDate: z.string().nullable(),
    postedDate: z.string().nullable(),
    merchant: z.string().nullable(),
    rawDescription: z.string().nullable(),
    sourceCategory: z.string().nullable(),
    sourceRefs: z.array(
      z.object({ source: z.string(), externalId: z.string() }),
    ),
    notes: z.string().nullable(),
  })
  .refine(
    (transaction) =>
      transaction.status !== "posted" ||
      Boolean(transaction.transactionDate || transaction.postedDate),
    {
      message:
        "Enter a transaction date or posting date for the posted transaction",
      path: ["postedDate"],
    },
  );

export type FinancialTransactionFormValues = z.infer<
  typeof financialTransactionFormSchema
>;

export const emptyFinancialTransactionForm: FinancialTransactionFormValues = {
  accountId: "",
  purchaseId: "",
  spendingCategoryId: null,
  itemizationExpectation: null,
  kind: "purchase",
  status: "pending",
  amount: 0,
  transactionDate: "",
  postedDate: "",
  merchant: "",
  rawDescription: "",
  sourceCategory: "",
  sourceRefs: [],
  notes: "",
};

export const normalizeFinancialTransactionForm = (
  values: FinancialTransactionFormValues,
) => ({
  ...values,
  purchaseId: values.purchaseId.trim() || null,
  spendingCategoryId: values.spendingCategoryId?.trim() || null,
  transactionDate: values.transactionDate || null,
  postedDate: values.postedDate || null,
  merchant: values.merchant?.trim() || null,
  rawDescription: values.rawDescription?.trim() || null,
  sourceCategory: values.sourceCategory?.trim() || null,
  notes: values.notes?.trim() || null,
  sourceRefs: values.sourceRefs
    .map((reference) => ({
      source: reference.source.trim(),
      externalId: reference.externalId.trim(),
    }))
    .filter((reference) => reference.source && reference.externalId),
});

export function FinancialTransactionFormFields({
  form,
  loadVendorInference,
  mode = "create",
}: {
  form: UseFormReturn<FinancialTransactionFormValues>;
  mode?: EditMode;
  loadVendorInference?: (merchant: string) => Promise<MerchantVendorInference>;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("financialTransaction");
  const financialTransactionSourceRefsField = requiredFieldModel(
    queryClient,
    "financialTransaction",
    "sourceRefs",
  );
  const idPrefix = useId();
  const merchant = useWatch({ control: form.control, name: "merchant" }) ?? "";
  const [debouncedMerchant] = useDebouncedValue(merchant, { wait: 350 });
  const [allPurchasesVendorId, setAllPurchasesVendorId] = useState<
    string | null
  >(null);
  const inferenceOptions = financialTransaction.vendorInference.queryOptions({
    merchant: debouncedMerchant,
  });
  const inferenceQuery = useQuery({
    ...inferenceOptions,
    queryFn: loadVendorInference
      ? () => loadVendorInference(debouncedMerchant)
      : inferenceOptions.queryFn,
    enabled: debouncedMerchant.trim() !== "",
  });
  const suggested =
    merchant === debouncedMerchant &&
    merchant.trim() !== "" &&
    inferenceQuery.isSuccess &&
    !inferenceQuery.isPlaceholderData &&
    inferenceQuery.data.status === "suggested"
      ? inferenceQuery.data.candidates[0]
      : null;
  const scopedVendorId =
    suggested && suggested.vendorId !== allPurchasesVendorId
      ? suggested.vendorId
      : null;

  return (
    <FormProvider {...form}>
      <div className="@container">
        <div className="grid min-w-0 gap-6 @2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <section aria-label="Transaction" className="min-w-0 space-y-3">
            <EntityPrimitiveFields
              entity="financialTransaction"
              mode={mode}
              section="identity"
            />
            <EntityPrimitiveFields
              entity="financialTransaction"
              mode={mode}
              include={["amount"]}
              options={{ amount: { step: "0.01" } }}
            />
            <EntityPrimitiveFields
              entity="financialTransaction"
              mode={mode}
              section="schedule"
            />
            <PickerField
              store="id"
              form={form}
              name="accountId"
              entity="financialAccount"
              label="Account"
              placeholder="Select account"
              SearchProvider={AccountSearch}
            />
            <Stack gap="tight">
              {scopedVendorId && suggested ? (
                <Row align="center" justify="between" gap="sm" wrap>
                  <span className="text-xs text-muted-foreground">
                    Suggested purchases · Showing purchases from{" "}
                    <EntityRefLink
                      entity="vendor"
                      id={scopedVendorId}
                      name={suggested.vendorName}
                    />
                  </span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() => setAllPurchasesVendorId(scopedVendorId)}
                  >
                    All purchases
                  </Button>
                </Row>
              ) : null}
              <PickerField
                store="id"
                form={form}
                name="purchaseId"
                entity="purchase"
                label="Purchase"
                placeholder="Optional linked purchase"
                SearchProvider={PurchaseSearch}
                scope={
                  scopedVendorId ? { vendorId: scopedVendorId } : undefined
                }
                clearable
              />
            </Stack>
            <PickerField
              store="id"
              form={form}
              name="spendingCategoryId"
              suggestField="spendingCategoryId"
              entity="spendingCategory"
              label="Spending category"
              placeholder="Optional spending category"
              SearchProvider={SpendingCategorySearch}
              clearable
            />
            <EntityPrimitiveFields
              entity="financialTransaction"
              mode={mode}
              section="main"
              exclude={["amount"]}
            />
          </section>
          <section
            aria-label="Statement"
            className="min-w-0 space-y-3 border-t border-border pt-4 @2xl:border-t-0 @2xl:border-l @2xl:pt-0 @2xl:pl-5"
          >
            <h3 className="eyebrow">Statement</h3>
            <EntityPrimitiveFields
              entity="financialTransaction"
              mode={mode}
              section="details"
            />
            {renderIntentField({
              queryClient,
              entity: "financialTransaction",
              field: financialTransactionSourceRefsField,
              // SAFETY: `renderIntentField` is shared across every entity's form
              // and so takes the broad `UseFormReturn<FieldValues>` RHF uses
              // internally; this form's own values (`FinancialTransactionFormValues`)
              // are a `FieldValues`-compatible shape, just not the literal generic
              // parameter RHF's invariant-ish method signatures expect here.
              form: form as never,
              idPrefix,
              mode,
              scopedValueRecord: {},
            })}
            <EntityPrimitiveFields
              entity="financialTransaction"
              mode={mode}
              section="notes"
              options={{ notes: { placeholder: "Optional evidence" } }}
            />
          </section>
        </div>
      </div>
    </FormProvider>
  );
}
