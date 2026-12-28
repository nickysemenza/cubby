import type { ExpenseShortcode } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { CloseIcon } from "~/ui/icons/close.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { InlineLoadFailure } from "~/ui/primitives/inline-load-failure";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { type OutingEditorProps, formatCents } from "./outing-editor";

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
    <Panel
      tone="record"
      title="Linked expenses & merch"
      headingAs="h3"
      caption={
        expenseData
          ? countLabel(expenseData.expenses.length, "expense line")
          : undefined
      }
    >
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
            what="linked expenses"
            error={expensesQuery.error}
            onRetry={() => {
              void expensesQuery.refetch();
            }}
          />
        ) : !expenseData || expenseData.expenses.length === 0 ? (
          <EmptyState size="inline">
            No spend-ledger expenses linked to this outing yet.
          </EmptyState>
        ) : (
          <Stack as="ul" gap="xs">
            {expenseData.expenses.map((exp) => (
              <li
                key={exp.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border/60 bg-sheet px-2.5 py-1.5 text-sm"
              >
                <Row align="center" wrap gap="xs">
                  {exp.date && (
                    <span className="font-mono text-xs text-muted-foreground">
                      {formatPlainDate(exp.date)}
                    </span>
                  )}
                  <EntityRefLink entity="expense" id={exp.id} name={exp.name} />
                  <Badge variant="outline" size="xs">
                    {exp.lineKind}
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
                <Row align="center" gap="xs">
                  {exp.costCents != null && (
                    <span className="font-mono text-xs font-medium">
                      {formatCents(exp.costCents)}
                    </span>
                  )}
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
                </Row>
              </li>
            ))}
          </Stack>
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
    </Panel>
  );
}
