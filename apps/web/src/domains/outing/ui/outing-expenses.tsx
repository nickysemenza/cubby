import {
  EXPENSE_LINE_KIND_LABELS,
  type ExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";
import type { ExpenseShortcode } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { CloseIcon } from "~/ui/icons/close.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { type OutingEditorProps, formatCents } from "./outing-editor";

function expenseLineKindLabel(value: string): string {
  return value in EXPENSE_LINE_KIND_LABELS
    ? EXPENSE_LINE_KIND_LABELS[value as ExpenseLineKind]
    : value;
}

export function OutingExpenses({ outingRecord }: OutingEditorProps) {
  const expensesQuery = useQuery(
    outing.expenses.queryOptions({ outingId: outingRecord.id }),
  );

  const [expenseToLink, setExpenseToLink] =
    useState<ComboboxItem<ExpenseShortcode> | null>(null);

  const setExpenses = useMutation({
    ...outing.setExpenses.mutationOptions(),
    onSuccess: () => {
      setExpenseToLink(null);
      toast.success("Outing expenses updated");
    },
    onError: (error) => {
      showErrorToast(error);
    },
  });

  const expenseData = expensesQuery.data;

  return (
    <Stack gap="sm" className="border-t border-hairline pt-4">
      <Row align="baseline" gap="xs">
        <h3 className="text-sm font-medium text-foreground-strong">
          Linked expenses & merch
        </h3>
        {expenseData && expenseData.expenses.length > 0 && (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {countLabel(expenseData.expenses.length, "expense line")}
          </span>
        )}
      </Row>
      <Stack gap="sm">
        <Row align="center" gap="xs">
          <div className="min-w-0 flex-1">
            <EntityReferencePicker
              entity="expense"
              label="Link expense to outing"
              placeholder="Search an expense line to link…"
              value={expenseToLink}
              setValue={setExpenseToLink}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!expenseToLink || setExpenses.isPending}
            onClick={() => {
              if (!expenseToLink) return;
              setExpenses.mutate({
                outingId: outingRecord.id,
                assignExpenseIds: [expenseToLink.id],
                unassignExpenseIds: [],
              });
            }}
          >
            <LinkIcon />
            Link
          </Button>
        </Row>

        {expensesQuery.isPending ? (
          <LoadingLine label="Loading linked expenses…" />
        ) : expensesQuery.isError ? (
          <InlineLoadFailure
            title="linked expenses"
            error={expensesQuery.error}
            onRetry={() => {
              void expensesQuery.refetch();
            }}
          />
        ) : !expenseData || expenseData.expenses.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No spend-ledger expenses linked to this outing yet.
          </p>
        ) : (
          <RecordList aria-label="Linked expenses & merch">
            {expenseData.expenses.map((exp) => (
              <RecordRow
                key={exp.id}
                primary={
                  <Row align="center" wrap gap="xs">
                    <EntityRefLink
                      entity="expense"
                      id={exp.id}
                      name={exp.name}
                    />
                    <Badge variant="outline" size="xs">
                      {expenseLineKindLabel(exp.lineKind)}
                    </Badge>
                    {exp.purchaseId && (
                      <EntityRefLink entity="purchase" id={exp.purchaseId} />
                    )}
                    {exp.productId && exp.productName && (
                      <EntityRefLink
                        entity="product"
                        id={exp.productId}
                        name={exp.productName}
                      />
                    )}
                  </Row>
                }
                secondary={
                  exp.date ? (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatPlainDate(exp.date)}
                    </span>
                  ) : undefined
                }
                trailing={
                  exp.costCents != null ? (
                    <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                      {formatCents(exp.costCents)}
                    </span>
                  ) : undefined
                }
                actions={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Unlink ${exp.name}`}
                    disabled={setExpenses.isPending}
                    onClick={() =>
                      setExpenses.mutate({
                        outingId: outingRecord.id,
                        assignExpenseIds: [],
                        unassignExpenseIds: [exp.id],
                      })
                    }
                  >
                    <CloseIcon />
                  </Button>
                }
                clip={false}
              />
            ))}
          </RecordList>
        )}

        {expenseData && expenseData.merchProducts.length > 0 && (
          <Stack gap="xs">
            <Description size="xs">Derived merch products</Description>
            <Row wrap gap="xs">
              {expenseData.merchProducts.map((merch) => (
                <EntityRefLink
                  key={merch.productId}
                  entity="product"
                  id={merch.productId}
                  name={merch.productName}
                  qualifier={formatCents(merch.totalCents)}
                />
              ))}
            </Row>
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}
