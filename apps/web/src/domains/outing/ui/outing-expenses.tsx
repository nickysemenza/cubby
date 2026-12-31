import type {
  ExpenseShortcode,
  OutingShortcode,
} from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityListFor } from "~/entity/entity-list";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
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

type ExpenseRow = ListRowOf<"expense">;
type OutingExpenseFilters = { outingId?: OutingShortcode[] };

const helper = createCubbyColumnHelper<ExpenseRow>();
const listExpenses = entityListFor("expense").listQueryPlan;

const EMBEDDED_TABLE_STATE = {
  initialSort: "date",
  initialSortDesc: true,
  initialPagination: { pageIndex: 0, pageSize: 50 },
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

function OutingExpensesTable({
  outingId,
  onUnlink,
  isPending,
}: {
  outingId: OutingShortcode;
  onUnlink: (expenseId: ExpenseShortcode) => void;
  isPending: boolean;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("expense");
  const onSaveField = useEntityFieldSave("expense");

  const embeddedColumns = useMemo(() => {
    const declared =
      entityMetadata(queryClient, "expense").summary.list.embeddedColumns ?? [];
    return declared.includes("lineKind") ? declared : [...declared, "lineKind"];
  }, [queryClient]);

  const initialColumnVisibility = useMemo(() => {
    const { fields, relatedViews } = entityMetadata(queryClient, "expense");
    const added = [
      "machineryStage",
      ...relatedViews.map((view) => `related:${view.key}`),
      ...fields.fields
        .filter(
          (field) =>
            field.display.list &&
            field.display.standard &&
            field.display.standard !== "name",
        )
        .map((field) => field.display.columnId ?? field.key),
    ];
    return Object.fromEntries(
      added
        .filter((id) => !embeddedColumns.includes(id))
        .map((id) => [id, false]),
    );
  }, [embeddedColumns, queryClient]);

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ExpenseRow>((add) => {
        createEntityDisplayColumns<ExpenseRow>(
          queryClient,
          "expense",
          helper,
          undefined,
          {
            only: embeddedColumns,
            skipSpecialized: true,
            onSaveField,
          },
        ).visit(add);
        add(
          helper.display({
            id: "unlinkExpense",
            header: "",
            enableSorting: false,
            meta: { className: "w-10" },
            cell: ({ row }) => (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Unlink ${row.original.name}`}
                disabled={isPending}
                onClick={(event) => {
                  event.stopPropagation();
                  onUnlink(row.original.id);
                }}
              >
                <CloseIcon />
              </Button>
            ),
          }),
        );
      }),
    [embeddedColumns, isPending, onSaveField, onUnlink, queryClient],
  );

  const scope = useMemo<OutingExpenseFilters>(
    () => ({ outingId: [outingId] }),
    [outingId],
  );

  const list = useEntityList<ExpenseRow, OutingExpenseFilters>({
    entity: "expense",
    queryOptions: listExpenses,
    scopeFilters: scope,
    columns,
    initialColumnVisibility,
    hiddenFilterColumns: ["outingId"],
    selectable: false,
    tableStateOptions: EMBEDDED_TABLE_STATE,
    preview: { responsiveInspector: true, mobileBehavior: "sheet" },
  });

  const { preview, floatingInspector, closePreview, ...inspection } =
    list.inspection;

  return (
    <ListWorkbench<ExpenseRow>
      model={list.workbench}
      mode="embedded"
      toolbarMode="none"
      showColumnMenu={false}
      ariaLabel="Linked expenses & merch"
      onRowClick={inspection.onRowClick}
      onRowHover={inspection.onRowHover}
      onRowHoverEnd={inspection.onRowHoverEnd}
      currentRowId={preview?.rowKey ?? preview?.id}
      inspector={{
        title: preview?.name ?? "Expense",
        content: floatingInspector,
        onClose: closePreview,
      }}
    />
  );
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

  const handleUnlink = useCallback(
    (expenseId: ExpenseShortcode) => {
      setExpenses.mutate({
        outingId: outingRecord.id,
        assignExpenseIds: [],
        unassignExpenseIds: [expenseId],
      });
    },
    [outingRecord.id, setExpenses],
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
          <OutingExpensesTable
            outingId={outingRecord.id}
            onUnlink={handleUnlink}
            isPending={setExpenses.isPending}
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
