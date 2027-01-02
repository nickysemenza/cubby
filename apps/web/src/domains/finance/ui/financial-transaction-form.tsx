import {
  financialTransactionKind,
  financialTransactionStatus,
  type PurchasePaymentStateOut,
} from "@cubby/schemas/financial-transaction";
import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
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
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { financialTransaction } from "~/integrations/tanstack-query/generated/domains/financialTransaction.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { getAppErrorDetails } from "~/lib/error-utils";
import { formatCurrency } from "~/lib/number-format";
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
    expectedPurchaseRevision: z.string().optional(),
    expectedPurchaseRevisionPurchaseId: z.string().optional(),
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

export const normalizeFinancialTransactionForm = ({
  expectedPurchaseRevision: rawExpectedPurchaseRevision,
  expectedPurchaseRevisionPurchaseId: _expectedPurchaseRevisionPurchaseId,
  ...values
}: FinancialTransactionFormValues) => {
  const purchaseId = values.purchaseId.trim() || null;
  const expectedPurchaseRevision = purchaseId
    ? rawExpectedPurchaseRevision?.trim() || undefined
    : undefined;
  return {
    ...values,
    purchaseId,
    ...(expectedPurchaseRevision !== undefined
      ? { expectedPurchaseRevision }
      : {}),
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
  };
};

type PurchaseGuardState =
  | { status: "idle" }
  | { status: "loading"; purchaseId: PurchaseShortcode }
  | {
      status: "ready";
      purchaseId: PurchaseShortcode;
      state: PurchasePaymentStateOut;
      reloaded: boolean;
    }
  | { status: "error"; purchaseId: PurchaseShortcode; message: string };

function formatPurchaseSummary(state: PurchasePaymentStateOut): string {
  const parts: string[] = [];
  if (state.date) parts.push(`Date ${state.date}`);
  if (state.statedTotal !== null) {
    parts.push(
      `Stated total ${formatCurrency(state.statedTotal, 2, { fixedCents: true })}`,
    );
  }
  parts.push(
    `${countLabel(state.expenseCount, "expense")} (${formatCurrency(state.expenseTotal, 2, { fixedCents: true })})`,
    `${countLabel(state.paymentCount, "payment")} (${formatCurrency(state.paymentTotal, 2, { fixedCents: true })})`,
  );
  return parts.join(" · ");
}

function clearExpectedPurchaseRevision(
  form: UseFormReturn<FinancialTransactionFormValues>,
) {
  form.setValue("expectedPurchaseRevision", undefined, { shouldDirty: false });
  form.setValue("expectedPurchaseRevisionPurchaseId", undefined, {
    shouldDirty: false,
  });
}

function usePurchasePaymentGuard({
  form,
  mode,
  selectedPurchaseId,
  watchedRevision,
  watchedRevisionPurchaseId,
  error,
  onConflictResolved,
  onSaveBlockedChange,
}: {
  form: UseFormReturn<FinancialTransactionFormValues>;
  mode: EditMode;
  selectedPurchaseId: PurchaseShortcode | null;
  watchedRevision: string | undefined;
  watchedRevisionPurchaseId: string | undefined;
  error: unknown;
  onConflictResolved?: () => void;
  onSaveBlockedChange?: (blocked: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [purchaseGuard, setPurchaseGuard] = useState<PurchaseGuardState>({
    status: "idle",
  });
  const [reloadRequest, setReloadRequest] = useState<{
    purchaseId: PurchaseShortcode;
    nonce: number;
  } | null>(null);
  const reloadNonce =
    reloadRequest?.purchaseId === selectedPurchaseId ? reloadRequest.nonce : 0;
  const triggerReload = () => {
    if (!selectedPurchaseId) return;
    setReloadRequest((prev) => ({
      purchaseId: selectedPurchaseId,
      nonce: prev?.purchaseId === selectedPurchaseId ? prev.nonce + 1 : 1,
    }));
  };
  const loadedPurchaseRef = useRef<PurchaseShortcode | null>(null);
  const prevPurchaseRef = useRef<PurchaseShortcode | null>(selectedPurchaseId);
  const onConflictResolvedRef = useRef(onConflictResolved);
  onConflictResolvedRef.current = onConflictResolved;

  const errorDetails =
    error !== null && error !== undefined ? getAppErrorDetails(error) : null;
  const hasStalePurchaseConflict =
    mode === "create" &&
    selectedPurchaseId !== null &&
    errorDetails?.reason === "RECORD_EDIT_STALE";

  useEffect(() => {
    if (prevPurchaseRef.current !== selectedPurchaseId) {
      prevPurchaseRef.current = selectedPurchaseId;
      if (hasStalePurchaseConflict) onConflictResolvedRef.current?.();
    }
  }, [hasStalePurchaseConflict, selectedPurchaseId]);

  useEffect(() => {
    if (mode !== "create" || selectedPurchaseId === null) {
      loadedPurchaseRef.current = null;
      setPurchaseGuard({ status: "idle" });
      clearExpectedPurchaseRevision(form);
      return;
    }
    const controller = new AbortController();
    const isReload =
      reloadNonce > 0 && loadedPurchaseRef.current === selectedPurchaseId;
    const isRetry = reloadNonce > 0;
    setPurchaseGuard({ status: "loading", purchaseId: selectedPurchaseId });
    clearExpectedPurchaseRevision(form);
    void financialTransaction.purchasePaymentState
      .call({ purchaseId: selectedPurchaseId }, { signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        loadedPurchaseRef.current = selectedPurchaseId;
        form.setValue("expectedPurchaseRevision", next.revision, {
          shouldDirty: false,
        });
        form.setValue(
          "expectedPurchaseRevisionPurchaseId",
          selectedPurchaseId,
          { shouldDirty: false },
        );
        setPurchaseGuard({
          status: "ready",
          purchaseId: selectedPurchaseId,
          state: next,
          reloaded: isReload,
        });
        if (isRetry) {
          void invalidateOperationTags(
            queryClient,
            exactRippleTags([["purchase"], ["financialTransaction"]]),
          );
          onConflictResolvedRef.current?.();
        }
      })
      .catch((loadError: unknown) => {
        if (controller.signal.aborted) return;
        clearExpectedPurchaseRevision(form);
        setPurchaseGuard({
          status: "error",
          purchaseId: selectedPurchaseId,
          message: getErrorMessage(loadError),
        });
      });
    return () => controller.abort();
  }, [form, mode, queryClient, reloadNonce, selectedPurchaseId]);

  // Dialog-open resets can clear hidden form metadata after an initial load
  // finishes; keep the form revision synced with the loaded Purchase guard.
  useEffect(() => {
    if (
      mode !== "create" ||
      selectedPurchaseId === null ||
      purchaseGuard.status !== "ready" ||
      purchaseGuard.purchaseId !== selectedPurchaseId
    ) {
      return;
    }
    if (watchedRevision !== purchaseGuard.state.revision) {
      form.setValue("expectedPurchaseRevision", purchaseGuard.state.revision, {
        shouldDirty: false,
      });
    }
    if (watchedRevisionPurchaseId !== selectedPurchaseId) {
      form.setValue("expectedPurchaseRevisionPurchaseId", selectedPurchaseId, {
        shouldDirty: false,
      });
    }
  }, [
    form,
    mode,
    purchaseGuard,
    selectedPurchaseId,
    watchedRevision,
    watchedRevisionPurchaseId,
  ]);

  const saveBlocked =
    mode === "create" &&
    selectedPurchaseId !== null &&
    (hasStalePurchaseConflict ||
      purchaseGuard.status !== "ready" ||
      purchaseGuard.purchaseId !== selectedPurchaseId);

  useEffect(() => {
    onSaveBlockedChange?.(saveBlocked);
  }, [onSaveBlockedChange, saveBlocked]);

  useEffect(() => () => onSaveBlockedChange?.(false), [onSaveBlockedChange]);

  return {
    purchaseGuard,
    errorDetails,
    hasStalePurchaseConflict,
    triggerReload,
  };
}

function StalePurchaseConflictBanner({
  errorMessage,
  purchaseGuard,
  selectedPurchaseId,
  onReload,
}: {
  errorMessage: string | undefined;
  purchaseGuard: PurchaseGuardState;
  selectedPurchaseId: PurchaseShortcode | null;
  onReload: () => void;
}) {
  const isLoading =
    purchaseGuard.status === "loading" &&
    purchaseGuard.purchaseId === selectedPurchaseId;
  const isError =
    purchaseGuard.status === "error" &&
    purchaseGuard.purchaseId === selectedPurchaseId;
  return (
    <section
      role="alert"
      aria-label="Purchase changed"
      className="mb-4 space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
    >
      <p className="font-medium text-foreground">
        Purchase changed since this form opened
      </p>
      <p className="text-muted-foreground">
        {errorMessage ??
          "This Purchase changed since the form opened. Reload the Purchase before saving."}{" "}
        Your entered values are kept.
      </p>
      {isError ? (
        <p className="text-xs text-destructive">{purchaseGuard.message}</p>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-draft-review-action=""
        disabled={isLoading}
        onClick={onReload}
      >
        {isLoading ? "Reloading Purchase…" : "Reload Purchase"}
      </Button>
    </section>
  );
}

function PurchaseGuardStatus({
  purchaseGuard,
  selectedPurchaseId,
  onReload,
}: {
  purchaseGuard: PurchaseGuardState;
  selectedPurchaseId: PurchaseShortcode | null;
  onReload: () => void;
}) {
  if (
    purchaseGuard.status === "idle" ||
    purchaseGuard.purchaseId !== selectedPurchaseId
  ) {
    return null;
  }
  if (purchaseGuard.status === "loading") {
    return (
      <output className="block text-xs text-muted-foreground">
        Checking current Purchase state…
      </output>
    );
  }
  if (purchaseGuard.status === "error") {
    return (
      <section
        role="alert"
        aria-label="Purchase unavailable"
        className="space-y-2 rounded-md border border-border bg-muted/40 p-2.5 text-xs"
      >
        <p className="text-foreground">
          Couldn’t load current Purchase state: {purchaseGuard.message}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onReload}>
          Retry
        </Button>
      </section>
    );
  }
  if (!purchaseGuard.reloaded) return null;
  return (
    <output className="block space-y-1 rounded-md border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground">
      <p className="font-medium text-foreground">
        Reloaded{" "}
        <EntityRefLink entity="purchase" id={purchaseGuard.state.purchaseId} />
      </p>
      <p className="tabular-nums">
        {formatPurchaseSummary(purchaseGuard.state)}
      </p>
      <p>Review the updated Purchase, then submit again to save.</p>
    </output>
  );
}

export function FinancialTransactionFormFields({
  form,
  mode = "create",
  error,
  onConflictResolved,
  onSaveBlockedChange,
}: {
  form: UseFormReturn<FinancialTransactionFormValues>;
  mode?: EditMode;
  error?: unknown;
  onConflictResolved?: () => void;
  onSaveBlockedChange?: (blocked: boolean) => void;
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
  const purchaseId =
    useWatch({ control: form.control, name: "purchaseId" }) ?? "";
  const watchedRevision = useWatch({
    control: form.control,
    name: "expectedPurchaseRevision",
  });
  const watchedRevisionPurchaseId = useWatch({
    control: form.control,
    name: "expectedPurchaseRevisionPurchaseId",
  });
  const parsedPurchase = parseShortcode(purchaseId.trim());
  const selectedPurchaseId =
    parsedPurchase?.type === "purchase" ? parsedPurchase.shortcode : null;
  const [debouncedMerchant] = useDebouncedValue(merchant, { wait: 350 });
  const [allPurchasesVendorId, setAllPurchasesVendorId] = useState<
    string | null
  >(null);

  const {
    purchaseGuard,
    errorDetails,
    hasStalePurchaseConflict,
    triggerReload,
  } = usePurchasePaymentGuard({
    form,
    mode,
    selectedPurchaseId,
    watchedRevision,
    watchedRevisionPurchaseId,
    error,
    onConflictResolved,
    onSaveBlockedChange,
  });

  const inferenceQuery = useQuery({
    ...financialTransaction.vendorInference.queryOptions({
      merchant: debouncedMerchant,
    }),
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
        {hasStalePurchaseConflict ? (
          <StalePurchaseConflictBanner
            errorMessage={errorDetails?.message}
            purchaseGuard={purchaseGuard}
            selectedPurchaseId={selectedPurchaseId}
            onReload={triggerReload}
          />
        ) : null}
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
              {!hasStalePurchaseConflict ? (
                <PurchaseGuardStatus
                  purchaseGuard={purchaseGuard}
                  selectedPurchaseId={selectedPurchaseId}
                  onReload={triggerReload}
                />
              ) : null}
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
