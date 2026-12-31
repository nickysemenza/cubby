import type { ExpenseShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ScopedRecordTable } from "~/entity/entity-detail/scoped-record-table";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { CloseIcon } from "~/ui/icons/close.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { type OutingEditorProps, formatCents } from "./outing-editor";

const BY_DATE = { field: "date", direction: "desc" } as const;
const LINE_KIND = ["lineKind"];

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

  const { mutate: changeExpenses, isPending } = setExpenses;
  const unlinkAction = useCallback(
    (row: { id: string; name?: string | null }) => (
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Unlink ${row.name ?? "expense"}`}
        disabled={isPending}
        onClick={(event) => {
          event.stopPropagation();
          changeExpenses({
            outingId: outingRecord.id,
            assignExpenseIds: [],
            unassignExpenseIds: [parseShortcodeFor("expense", row.id)],
          });
        }}
      >
        <CloseIcon />
      </Button>
    ),
    [changeExpenses, isPending, outingRecord.id],
  );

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
          <ScopedRecordTable
            source="outing"
            recordId={outingRecord.id}
            target="expense"
            filterKey="outingId"
            title="Linked expenses & merch"
            sort={BY_DATE}
            also={LINE_KIND}
            rowAction={unlinkAction}
          />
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
