import { fieldDecisionOf, fieldValueOf } from "@cubby/schemas/field-envelope";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  ExpenseItemDetailReview,
  PurchaseDefaultReview,
} from "~/domains/finance/ui/spending-classification-review";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { renderDetailFieldValue } from "~/entity/display/entity-display";
import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useEntityMetadata } from "~/entity/metadata";
import { formatCurrency } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

/** Allocated projects retain their per-share amounts; proposals use the shared queue. */
export function ExpenseProjectField({ expense }: { expense: ExpenseOut }) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata("expense");
  const projectField = metadata.fields.fields.find(
    (field) => field.key === "projectId",
  );
  // Regression: without min-w-0, a share's project link did not truncate and
  // pushed its amount past the two-column facts.
  return (
    <Stack gap="xs" className="min-w-0">
      {fieldDecisionOf(expense.fields.projectId)?.provenance?.kind ===
      "allocated" ? (
        <Stack gap="xs" className="min-w-0">
          {(expense.projectAllocations ?? []).map((share) => (
            <div
              key={share.projectId ?? "unassigned"}
              className="flex min-w-0 items-baseline justify-between gap-3"
            >
              {share.projectId ? (
                <EntityRefLink
                  entity="project"
                  data={{
                    id: share.projectId,
                    name: share.projectName ?? share.projectId,
                  }}
                />
              ) : (
                <span>{SHARED_COPY.spending.unassigned}</span>
              )}
              <span className="shrink-0 font-mono tabular-nums">
                {share.amount === null
                  ? SHARED_COPY.spending.unpriced
                  : formatCurrency(share.amount)}
              </span>
            </div>
          ))}
          {expense.projectAllocations?.some((share) => share.incomplete) ? (
            <Description size="xs">
              {SHARED_COPY.spending.incompleteSplit}
            </Description>
          ) : null}
        </Stack>
      ) : projectField ? (
        renderDetailFieldValue(queryClient, "expense", expense, projectField)
      ) : null}
    </Stack>
  );
}

export function ExpenseCategoryReview({ id }: { id: string }) {
  const query = useQuery(entityDetailFor("expense").queryOptions(id));
  if (query.isError)
    return (
      <InlineLoadFailure
        title="the expense"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  if (query.isPending) return <LoadingLine label="Loading expense…" />;
  if (!query.data) return <Description>Expense unavailable</Description>;
  return <CategoryScope expense={query.data} />;
}

function CategoryScope({ expense }: { expense: ExpenseOut }) {
  const { controls, assignment } = expense.fields.spendingCategoryId.current;
  const purchaseId = fieldValueOf(expense.fields.purchaseId);
  if (
    controls.kind !== "editable" ||
    fieldValueOf(expense.fields.lineKind) !== "principal"
  )
    return <Description>This line cannot be edited here.</Description>;
  return (
    <Stack gap="sm">
      <ExpenseItemDetailReview
        key={expense.id}
        expenseIds={[expense.id]}
        canReset={
          assignment?.kind === "value" && controls.reset.kind === "available"
        }
      />
      {purchaseId && (
        <Disclosure keepFolded summary="Review the purchase default">
          <PurchaseDefaultReview key={purchaseId} purchaseId={purchaseId} />
        </Disclosure>
      )}
    </Stack>
  );
}

export function ExpenseCategoryField({ expense }: { expense: ExpenseOut }) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata("expense");
  const categoryField = metadata.fields.fields.find(
    (field) => field.key === "spendingCategoryId",
  );
  if (!categoryField) return null;
  const { controls } = expense.fields.spendingCategoryId.current;
  const canUseDetail =
    controls.kind === "editable" &&
    fieldValueOf(expense.fields.lineKind) === "principal";
  return (
    // An inherited value's row keeps to one line; the review text may wrap.
    <Stack gap="xs" className="min-w-0 whitespace-normal">
      {renderDetailFieldValue(queryClient, "expense", expense, categoryField)}
      {canUseDetail && (
        <Disclosure summary={SHARED_COPY.spending.reviewCategory}>
          <CategoryScope expense={expense} />
        </Disclosure>
      )}
    </Stack>
  );
}

type ExpenseOut = DetailRecordOf<"expense">;
