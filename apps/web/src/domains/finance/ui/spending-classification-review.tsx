import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  ProductCategoryShortcode,
  SpendingCategoryShortcode,
  ExpenseShortcode,
  PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { productCategoryShortcode } from "@cubby/schemas/identifiers";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
  type VendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
import type {
  SpendingClassificationReviewInput,
  SpendingClassificationReviewPreview,
} from "@cubby/schemas/spending-classification-review";
import { spendingClassificationReviewResult } from "@cubby/schemas/spending-classification-review";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useInspectorDraft } from "~/entity/fields/explanation/inspector-draft";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { useEntityMetadata } from "~/entity/metadata";
import { buildRecordComboboxItem } from "~/entity/picker/combobox-builders";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { Picker as RecordPicker } from "~/entity/picker/picker";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { spendingClassification } from "~/integrations/tanstack-query/generated/domains/spendingClassification.gen";
import { formatCurrency } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

const MAPPING_MODE_OPTIONS: readonly PickerOption[] = [
  { value: "inherit", label: "Use ancestor mapping" },
  { value: "mapped", label: "Map to spending category" },
  { value: "blocked", label: "Keep unresolved" },
];

const CategorySearch = referenceEntitySearch("productCategory", {
  allowGroupOnly: true,
});

/** The Vendor declaration owns the profile choices and their labels. */
function SpendingProfilePicker({
  inputId,
  value,
  disabled,
  onValueChange,
}: {
  inputId: string;
  value: VendorSpendingProfile;
  disabled: boolean;
  onValueChange: (value: VendorSpendingProfile) => void;
}) {
  const options = (
    useEntityMetadata("vendor").fields.fields.find(
      (field) => field.key === "spendingProfile",
    )?.control?.options ?? []
  ).map(({ value: option, label }) => ({ value: option, label }));
  return (
    <Picker
      mode="choose"
      inputId={inputId}
      label="Merchant context"
      options={options}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onValueChange(vendorSpendingProfile.parse(next))}
    />
  );
}

type ImpactRecord = NonNullable<
  SpendingClassificationReviewPreview["records"]
>[number];

function ImpactRows({ rows }: { rows: ImpactRecord[] }) {
  const [count, setCount] = useState(10);
  const names = (items: ImpactRecord["before"]) =>
    items
      .map((name) => name ?? SHARED_COPY.spending.uncategorized)
      .join(", ") || "No allocation";
  return (
    <div className="divide-y divide-border text-xs">
      {rows.slice(0, count).map((row) => (
        <div
          key={row.expenseId}
          className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 py-1.5"
        >
          <div className="min-w-0">
            <EntityRefLink
              entity="expense"
              id={row.expenseId}
              name={row.name}
            />
          </div>
          <span className="break-words">
            {row.outcome === "changed" ? (
              <>
                <span className="text-muted-foreground">
                  {names(row.before)}
                </span>{" "}
                → {names(row.after)}
              </>
            ) : (
              names(row.after)
            )}
          </span>
        </div>
      ))}
      {count < rows.length && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setCount((n) => n + 25)}
        >
          Show more · {rows.length - count} left
        </Button>
      )}
    </div>
  );
}

function ImpactRecords({
  review,
}: {
  review: SpendingClassificationReviewPreview;
}) {
  if (!review.records?.length) return null;
  const changed = review.records.filter((row) => row.outcome === "changed");
  const preserved = review.records.filter((row) => row.outcome === "preserved");
  const assigned = review.records.filter((row) => row.outcome === "assignment");
  return (
    <div className="space-y-2 text-sm">
      {review.recordCounts &&
        Object.values(review.recordCounts).some((n) => n > 100) && (
          <Description>
            Showing the latest 100 per group. All {review.recordCounts.changed}{" "}
            changes, {review.recordCounts.assignment} assignments and{" "}
            {review.recordCounts.preserved} preserved overrides are included in
            the totals.
          </Description>
        )}
      {changed.length > 0 && <ImpactRows rows={changed} />}
      {assigned.length > 0 && (
        <Disclosure
          keepFolded
          summary={<>Selected · same allocation ({assigned.length})</>}
        >
          <ImpactRows rows={assigned} />
        </Disclosure>
      )}
      {preserved.length > 0 && (
        <Disclosure
          keepFolded
          summary={
            <>
              Preserved overrides (
              {review.recordCounts?.preserved ?? preserved.length})
            </>
          }
        >
          <ImpactRows rows={preserved} />
        </Disclosure>
      )}
    </div>
  );
}

/** What a reviewed change moves between categories, in dollars. */
export function CategoryDeltas({
  review,
}: {
  review: SpendingClassificationReviewPreview;
}) {
  const moved = review.categoryDeltas.filter((row) => row.deltaCents !== "0");
  if (!moved.length)
    return <Description>No category dollar totals change.</Description>;
  const dollars = (cents: string) =>
    formatCurrency(Number(cents) / 100, 2, { fixedCents: true }).replace(
      "$",
      "",
    );
  // Spending that moves in prints `+`, and spending that moves out `−`.
  const signed = (cents: string) =>
    Number(cents) > 0 ? `+${dollars(cents)}` : dollars(cents);
  return (
    <StaticTable
      rows={moved}
      rowKey={(row) => row.spendingCategoryId ?? "unknown"}
      className="text-sm"
      columns={(col) => [
        col.text("Category", (row) =>
          row.spendingCategoryId ? (
            <SpendingCategoryLabel
              id={row.spendingCategoryId}
              name={row.spendingCategoryName}
            />
          ) : (
            <span className="text-muted-foreground">
              {SHARED_COPY.spending.uncategorized}
            </span>
          ),
        ),
        col.text("Before", (row) => dollars(row.beforeCents), {
          unit: "$",
          headClassName: "text-right",
          cellClassName: "text-right font-mono tabular-nums",
        }),
        col.text(SHARED_COPY.spending.change, (row) => signed(row.deltaCents), {
          unit: "$",
          headClassName: "text-right",
          cellClassName: "text-right font-mono tabular-nums",
        }),
        col.text("After", (row) => dollars(row.afterCents), {
          unit: "$",
          headClassName: "text-right",
          cellClassName: "text-right font-mono tabular-nums",
        }),
      ]}
    />
  );
}

function reviewScope(request: SpendingClassificationReviewInput) {
  switch (request.action) {
    case "purchase":
      return request.purchaseId;
    case "expenseAssignments":
      return request.assignments
        .map((row) => row.expenseId)
        .toSorted()
        .join(",");
    case "expenses":
      return request.expenseIds.toSorted().join(",");
    case "vendor":
      return request.vendorId;
    case "productCategory":
      return request.productCategoryId;
    case "products":
      return request.productIds.toSorted().join(",");
    case "spendingCategoryMerge":
      return request.keepId;
  }
}

// Saving can remount the record while invalidating its reads. Keep the
// server's inverse with the successful mutation and scope it to this editor.
function useReviewReceipt(request: SpendingClassificationReviewInput) {
  const scope = reviewScope(request);
  const receipts = useMutationState({
    filters: {
      mutationKey: spendingClassification.apply.mutationOptions().mutationKey,
      exact: true,
      status: "success",
    },
    select: (mutation) => {
      const result = spendingClassificationReviewResult.safeParse(
        mutation.state.data,
      );
      if (!result.success || reviewScope(result.data.impact.request) !== scope)
        return null;
      return {
        reversed: mutation.meta?.classificationUndo === true,
        undo: result.data.undo,
      };
    },
  }).filter((receipt) => receipt !== null);
  const latest = receipts.at(-1);
  return latest && !latest.reversed ? latest.undo : undefined;
}

function reviewSummary(
  request: SpendingClassificationReviewInput,
  canReset: boolean,
) {
  return request.action === "purchase"
    ? request.spendingCategoryId
      ? "Set this purchase default. Explicit line categories stay in place."
      : canReset
        ? "Clear this purchase default or choose a replacement. Explicit line categories stay in place."
        : "Choose a default for this purchase. Explicit line categories stay in place."
    : request.action === "expenses"
      ? request.spendingCategoryId
        ? "Set this spending category on the selected expenses. Recorded amounts stay unchanged."
        : !canReset
          ? "Choose a spending category to preview the change."
          : "Clear the selected assignments and use eligible defaults. Recorded amounts stay unchanged."
      : request.action === "spendingCategoryMerge"
        ? "Every Expense, Purchase, transaction, merchant default, and Item category mapping in the merged categories moves to the kept category, including past spending."
        : "Defaults update past and future Expenses. Explicit Expense categories stay in place.";
}

// Per-line inverse assignments are returned by Apply, never authored in the single-category picker.
type ReviewDraft = Exclude<
  SpendingClassificationReviewInput,
  { action: "expenseAssignments" }
>;

function ClassificationReview({
  canReset = false,
  initial,
  initialCategory,
  initialParent,
  onApplied,
  onApplyingChange,
  onCancel,
}: {
  canReset?: boolean;
  onApplied?: () => void;
  onApplyingChange?: (pending: boolean) => void;
  onCancel?: () => void;
  initial: ReviewDraft;
  initialCategory?: ComboboxItem<SpendingCategoryShortcode> | null;
  initialParent?: ComboboxItem<ProductCategoryShortcode> | null;
}) {
  const mappingId = useId();
  const parentId = useId();
  const profileId = useId();
  const categoryId = useId();
  const [request, setRequest] = useState(initial);
  const [parent, setParent] = useState(initialParent ?? null);
  const startingCategory =
    (): ComboboxItem<SpendingCategoryShortcode> | null => {
      if (initialCategory !== undefined) return initialCategory;
      const id =
        initial.action === "products" ||
        initial.action === "spendingCategoryMerge"
          ? null
          : initial.action === "vendor"
            ? initial.defaultSpendingCategoryId
            : initial.spendingCategoryId;
      return id ? { id, name: id } : null;
    };
  const [category, setCategory] = useState(startingCategory);
  const [dirty, setDirty] = useState(false);
  const [review, setReview] =
    useState<SpendingClassificationReviewPreview | null>(null);
  const preview = useMutation({
    mutationFn: (input: SpendingClassificationReviewInput) =>
      spendingClassification.preview.call({ request: input }),
  });
  const apply = useMutation(spendingClassification.apply.mutationOptions());
  const undoOptions = spendingClassification.apply.mutationOptions();
  const undo = useMutation({
    ...undoOptions,
    meta: { ...undoOptions.meta, classificationUndo: true },
  });
  const inverse = useReviewReceipt(initial);
  const busy = preview.isPending || apply.isPending || undo.isPending;
  const pendingReview = !apply.isSuccess && (dirty || review !== null);
  // Once nothing is unsaved the form shows what the record says is saved.
  // After Undo it would otherwise still hold the change that was undone.
  const saved = JSON.stringify([initial, initialParent?.id]);
  const [shownSaved, setShownSaved] = useState(saved);
  if (saved !== shownSaved && !busy && !pendingReview) {
    setShownSaved(saved);
    setRequest(initial);
    setCategory(startingCategory());
    setParent(initialParent ?? null);
    setDirty(false);
  }
  useInspectorDraft(busy || pendingReview);
  const setDraft = (next: ReviewDraft) => {
    setDirty(true);
    setRequest(next);
    setReview(null);
    apply.reset();
    undo.reset();
    preview.reset();
  };
  return (
    <div className="max-w-2xl space-y-4">
      <p className="text-sm text-muted-foreground">
        {reviewSummary(request, canReset)} Review the change before applying it.
      </p>
      {request.action === "productCategory" && (
        <div className="space-y-1 text-sm">
          <Label htmlFor={mappingId}>Item category mapping</Label>
          <Picker
            mode="choose"
            inputId={mappingId}
            label="Item category mapping"
            options={MAPPING_MODE_OPTIONS}
            value={request.spendingCategoryMode}
            disabled={busy}
            onValueChange={(next) => {
              const mode = spendingCategoryMappingMode.parse(next);
              setDraft({
                ...request,
                spendingCategoryMode: mode,
                spendingCategoryId:
                  mode === "mapped"
                    ? (category?.id ?? request.spendingCategoryId)
                    : null,
              });
            }}
          />
        </div>
      )}
      {request.action === "productCategory" && (
        <div className="space-y-1 text-sm">
          <Label htmlFor={parentId}>Parent category</Label>
          <CategorySearch>
            {({ items, ...search }) => (
              <RecordPicker
                {...search}
                entity="productCategory"
                inputId={parentId}
                label="Parent category"
                items={items}
                value={parent}
                disabled={busy}
                clearable
                placeholder="Root category"
                setValue={(item) => {
                  if (!item) {
                    setParent(null);
                    setDraft({ ...request, parentId: null });
                    return;
                  }
                  const parentId = productCategoryShortcode.parse(item.id);
                  setParent({ ...item, id: parentId });
                  setDraft({ ...request, parentId });
                }}
              />
            )}
          </CategorySearch>
        </div>
      )}
      {request.action === "vendor" && (
        <div className="space-y-1 text-sm">
          <div className="flex items-center gap-1">
            <Label htmlFor={profileId}>Merchant context</Label>
            <WhyValue
              entity="vendor"
              id={request.vendorId}
              field="spendingProfile"
              label="Merchant context"
            />
          </div>
          <SpendingProfilePicker
            inputId={profileId}
            value={request.spendingProfile}
            disabled={busy}
            onValueChange={(spendingProfile) =>
              setDraft({ ...request, spendingProfile })
            }
          />
          {request.spendingProfile === vendorSpendingProfile.enum.unspecified &&
            request.defaultSpendingCategoryId !== null && (
              <Description>
                Choose a merchant context before expenses can inherit this
                category.
              </Description>
            )}
          {request.spendingProfile ===
            vendorSpendingProfile.enum.mixed_retail && (
            <Description>
              Mixed retail expenses do not inherit a vendor default. Categorize
              by item or set a category on the purchase.
            </Description>
          )}
        </div>
      )}
      {request.action !== "products" &&
        request.action !== "spendingCategoryMerge" &&
        (request.action !== "productCategory" ||
          request.spendingCategoryMode === "mapped") && (
          <div className="space-y-1 text-sm">
            <div className="flex items-center gap-1">
              <Label htmlFor={categoryId}>Spending category</Label>
              {request.action === "vendor" && (
                <WhyValue
                  entity="vendor"
                  id={request.vendorId}
                  field="defaultSpendingCategoryId"
                  label="Spending category"
                />
              )}
            </div>
            <EntityReferencePicker
              entity="spendingCategory"
              inputId={categoryId}
              label="Spending category"
              value={category}
              disabled={busy}
              placeholder="Choose spending category"
              setValue={(item) => {
                setCategory(item);
                setDraft(
                  request.action === "vendor"
                    ? {
                        ...request,
                        defaultSpendingCategoryId: item?.id ?? null,
                      }
                    : { ...request, spendingCategoryId: item?.id ?? null },
                );
              }}
            />
          </div>
        )}
      <Button
        variant="outline"
        disabled={
          busy ||
          ((request.action === "expenses" || request.action === "purchase") &&
            !canReset &&
            !request.spendingCategoryId) ||
          (request.action === "productCategory" &&
            request.spendingCategoryMode === "mapped" &&
            request.spendingCategoryId === null)
        }
        onClick={() => {
          setReview(null);
          apply.reset();
          undo.reset();
          preview.mutate(request, { onSuccess: setReview });
        }}
      >
        Preview historical impact
      </Button>
      {pendingReview && (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            if (onCancel) {
              onCancel();
              return;
            }
            setDraft(initial);
            setDirty(false);
            setCategory(startingCategory());
            setParent(initialParent ?? null);
          }}
        >
          Cancel
        </Button>
      )}
      {preview.error && <InlineLoadFailure error={preview.error} />}
      {review && (
        <div className="space-y-3 border-t pt-4" aria-live="polite">
          {request.action === "productCategory" &&
            request.parentId !== undefined && (
              <Description>
                Requested parent:{" "}
                {request.parentId === null
                  ? "Root category"
                  : (parent?.name ?? request.parentId)}
                . This move applies with the reviewed mapping.
              </Description>
            )}
          <p className="text-sm">
            {review.changedExpenseCount} of {review.expenseCount} Expenses
            change classification. Uncategorized or incomplete:{" "}
            {review.beforeUncategorizedExpenseCount} →{" "}
            {review.afterUncategorizedExpenseCount}.{" "}
            {review.unpricedExpenseCount > 0 &&
              `${review.unpricedExpenseCount} unpriced Expenses are excluded from dollar totals.`}
          </p>
          <ImpactRecords key={review.fingerprint} review={review} />
          <Description size="xs">
            All history, including planned. Expense totals stay the same.
          </Description>
          <CategoryDeltas review={review} />
          <Button
            disabled={busy || apply.isSuccess}
            onClick={() => {
              onApplyingChange?.(true);
              apply.mutate(
                { request: review.request, fingerprint: review.fingerprint },
                {
                  onSuccess: onApplied,
                  onSettled: () => onApplyingChange?.(false),
                },
              );
            }}
          >
            {undo.isSuccess
              ? "Undone"
              : apply.isSuccess
                ? "Saved"
                : "Save reviewed change"}
          </Button>
          {apply.error && <ActionFailureNotice error={apply.error} />}
        </div>
      )}
      {inverse && (!review || apply.isSuccess) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs">
          <span>Last saved category change</span>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || undo.isError}
            onClick={() => undo.mutate(inverse)}
          >
            Undo
          </Button>
        </div>
      )}
      {undo.error && (
        <ActionFailureNotice title="Couldn't undo" error={undo.error} />
      )}
    </div>
  );
}

export function ProductCategoryClassification({
  record,
  suggestedCategory,
}: {
  record: ProductCategoryOut;
  suggestedCategory?: {
    id: SpendingCategoryShortcode;
    name?: string | null;
    emoji?: string | null;
  } | null;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("spendingCategory");
  const effectiveRecordSpendingCategoryId = fieldValueOf(
    record.fields.spendingCategoryId,
  );
  const useSuggestion = Boolean(
    suggestedCategory &&
    (record.spendingCategoryMode !== "mapped" ||
      effectiveRecordSpendingCategoryId !== suggestedCategory.id),
  );
  const initialCategoryId = useSuggestion
    ? (suggestedCategory?.id ?? null)
    : effectiveRecordSpendingCategoryId;
  const initialCategoryName = useSuggestion
    ? (suggestedCategory?.name ?? null)
    : record.spendingCategoryName;
  const initialCategoryEmoji = useSuggestion
    ? (suggestedCategory?.emoji ?? null)
    : record.spendingCategoryEmoji;

  return (
    <ClassificationReview
      key={`${record.id}:${useSuggestion ? (suggestedCategory?.id ?? "") : ""}`}
      initialParent={
        record.parentId
          ? {
              id: record.parentId,
              name: fieldValueOf(record.fields.parentName) ?? "Parent category",
            }
          : null
      }
      initialCategory={
        initialCategoryId
          ? buildRecordComboboxItem(queryClient, "spendingCategory", {
              id: initialCategoryId,
              name: initialCategoryName,
              emoji: initialCategoryEmoji,
            })
          : null
      }
      initial={{
        // Only the parent picker adds parentId; mapping edits must not restore stale topology.
        action: "productCategory",
        productCategoryId: record.id,
        spendingCategoryMode: useSuggestion
          ? "mapped"
          : record.spendingCategoryMode,
        spendingCategoryId: useSuggestion
          ? (suggestedCategory?.id ?? null)
          : record.spendingCategoryMode === "mapped"
            ? effectiveRecordSpendingCategoryId
            : null,
      }}
    />
  );
}

export function PurchaseDefaultReview({
  purchaseId,
}: {
  purchaseId: PurchaseShortcode;
}) {
  const query = useQuery(entityDetailFor("purchase").queryOptions(purchaseId));
  if (query.isError) return <InlineLoadFailure error={query.error} />;
  const record = query.data;
  if (!record)
    return query.isPending ? (
      <LoadingLine label="Loading purchase…" />
    ) : (
      <Description>Purchase unavailable</Description>
    );
  const field = record.fields.spendingCategoryId;
  const controls = field.current.controls;
  return (
    <Stack gap="xs">
      <EntityRefLink entity="purchase" id={purchaseId} />
      {controls.kind === "editable" &&
      (record.spendingCategoryOrigin === "manual" ||
        record.spendingCategoryOrigin === "legacy") ? (
        <ClassificationReview
          key={purchaseId}
          canReset={
            field.current.assignment?.kind === "value" &&
            controls.reset.kind === "available"
          }
          initial={{ action: "purchase", purchaseId, spendingCategoryId: null }}
        />
      ) : (
        <Description>
          This default comes from the purchase source. Edit the expense instead.
        </Description>
      )}
    </Stack>
  );
}

export function ExpenseItemDetailReview({
  canReset,
  expenseIds,
  suggestedCategory,
}: {
  canReset: boolean;
  expenseIds: ExpenseShortcode[];
  suggestedCategory?: {
    id: SpendingCategoryShortcode;
    name?: string | null;
    emoji?: string | null;
  } | null;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("spendingCategory");
  return (
    <ClassificationReview
      key={`${expenseIds.join(",")}:${suggestedCategory?.id ?? ""}`}
      canReset={canReset}
      initialCategory={
        suggestedCategory
          ? buildRecordComboboxItem(queryClient, "spendingCategory", {
              id: suggestedCategory.id,
              name: suggestedCategory.name ?? null,
              emoji: suggestedCategory.emoji ?? null,
            })
          : null
      }
      initial={{
        action: "expenses",
        expenseIds,
        spendingCategoryId: suggestedCategory?.id ?? null,
      }}
    />
  );
}
/** A spending category merge moves history, so it applies only through review. */
export function SpendingCategoryMergeReview({
  keepId,
  mergeIds,
  onApplied,
  onApplyingChange,
  onCancel,
}: {
  keepId: SpendingCategoryShortcode;
  mergeIds: SpendingCategoryShortcode[];
  onApplied?: () => void;
  onApplyingChange?: (pending: boolean) => void;
  onCancel?: () => void;
}) {
  return (
    <ClassificationReview
      initial={{ action: "spendingCategoryMerge", keepId, mergeIds }}
      onApplied={onApplied}
      onApplyingChange={onApplyingChange}
      onCancel={onCancel}
    />
  );
}
export function VendorClassification({ record }: { record: VendorOut }) {
  const queryClient = useQueryClient();
  useEntityMetadata("spendingCategory");
  const effectiveRecordDefaultSpendingCategoryId = fieldValueOf(
    record.fields.defaultSpendingCategoryId,
  );
  const effectiveRecordSpendingProfile = fieldValueOf(
    record.fields.spendingProfile,
  );

  return (
    <ClassificationReview
      key={record.id}
      initialCategory={
        effectiveRecordDefaultSpendingCategoryId
          ? buildRecordComboboxItem(queryClient, "spendingCategory", {
              id: effectiveRecordDefaultSpendingCategoryId,
              name: record.defaultSpendingCategoryName,
              emoji: record.defaultSpendingCategoryEmoji,
            })
          : null
      }
      initial={{
        action: "vendor",
        vendorId: record.id,
        spendingProfile: effectiveRecordSpendingProfile ?? "unspecified",
        defaultSpendingCategoryId: effectiveRecordDefaultSpendingCategoryId,
      }}
    />
  );
}

type ProductCategoryOut = DetailRecordOf<"productCategory">;
type VendorOut = DetailRecordOf<"vendor">;
