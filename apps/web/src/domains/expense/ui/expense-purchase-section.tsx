import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, type FC } from "react";
import { z } from "zod";

import { partitionReceiptLines } from "~/domains/purchase/ui/purchase-receipt-lines";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { readRecordField } from "~/entity/entity-references";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { createImageColumn } from "~/entity/table/column-helpers";
import {
  ListWorkbench,
  useBoundedListWorkbench,
} from "~/entity/table/list-workbench";
import { expense as expenseOperations } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCurrency } from "~/lib/number-format";
import { SourceMoneySubtext } from "~/ui/data-ink/currency-value";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { NoneValue } from "~/ui/primitives/none-value";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

// Module-level so the fallback keeps a stable reference across renders.
const NO_OTHER_EXPENSES: ExpenseOut[] = [];

const helper = createCubbyColumnHelper<ExpenseOut>();

type ChargeContextQuery = ReturnType<
  typeof expenseOperations.chargeContext.queryOptions
>;

interface ExpensePurchaseOperations {
  chargeContext: (expenseId: ExpenseOut["id"]) => ChargeContextQuery;
}

interface ExpensePurchaseSectionProps {
  expense: ExpenseOut;
  operations?: ExpensePurchaseOperations;
  /**
   * The purchase total line ("3 expenses · $50.00 · 1 without a cost"), as the section read
   * words it. Summed on the server so every client reconciles to the same figure.
   */
  summaryLine?: string | null;
}

const productionOperations: ExpensePurchaseOperations = {
  chargeContext: expenseOperations.chargeContext.queryOptions,
};

/**
 * "In the same purchase": who bought it, the line this one cancels, and the
 * other lines filed under the purchase. The purchase itself is linked from the
 * record's Purchase facts.
 *
 * An Expense belongs to its Purchase through `purchaseId`, including when
 * the vendor supplies no order number. The server computes the summary from
 * that Purchase's ledger lines.
 */
export const ExpensePurchaseSection: FC<ExpensePurchaseSectionProps> = ({
  expense,
  operations = productionOperations,
  summaryLine = null,
}) => {
  const effectiveExpensePurchaseId = fieldValueOf(expense.fields.purchaseId);

  const { data, isPending, isError, error, refetch } = useQuery({
    ...operations.chargeContext(expense.id),
    enabled: effectiveExpensePurchaseId != null,
  });
  const others = data?.siblings ?? NO_OTHER_EXPENSES;
  const purchase = data?.purchase;
  const imageRefs = useMemo(
    () => [
      ...(purchase?.purchaserId
        ? [
            {
              entityKind: "ledgerParty" as const,
              entityId: purchase.purchaserId,
            },
          ]
        : []),
      ...others.flatMap((line) => [
        { entityKind: "expense" as const, entityId: line.id },
        ...beneficiaryParties(line).flatMap((party) =>
          party.partyId
            ? [{ entityKind: "ledgerParty" as const, entityId: party.partyId }]
            : [],
        ),
      ]),
    ],
    [purchase, others],
  );
  const displayImages = useEntityDisplayImages(imageRefs);

  // A vendor edit can detach the Expense while this section is mounted.
  if (!effectiveExpensePurchaseId) return null;

  // `isPending` gates the Expense list: without it "only Expense in this Purchase"
  // flashes on every load, which reads as an answer rather than a pending state.
  if (isPending) {
    return <LoadingLine label="Loading purchase…" />;
  }

  if (isError) {
    return (
      <InlineLoadFailure
        title="the purchase items"
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }

  // The expense can be detached (or its purchase deleted) after this detail
  // payload was fetched. Do not render a stale purchase link in that window.
  if (!data) return null;
  const purchaserId = data.purchase.purchaserId;

  const cancels = others.find((line) => line.id === expense.offsetsExpenseId);

  return (
    <Stack gap="sm">
      {purchaserId ? (
        <Row align="center" wrap gap="sm" className="min-w-0 text-sm">
          <span className="text-muted-foreground">Bought by</span>
          <EntityRefLink
            displayImage={
              displayImages[
                entityDisplayImageKey({
                  entityKind: "ledgerParty",
                  entityId: purchaserId,
                })
              ] ?? null
            }
            entity="ledgerParty"
            id={purchaserId}
            name={data.purchase.purchaserName}
          />
        </Row>
      ) : null}
      {cancels ? (
        <Row align="center" wrap gap="sm" className="min-w-0 text-sm">
          <span className="text-muted-foreground">Cancels</span>
          <EntityRefLink entity="expense" id={cancels.id} name={cancels.name} />
        </Row>
      ) : null}

      {others.length === 0 ? null : (
        <SiblingExpenses
          lines={others}
          displayImages={displayImages}
          summaryLine={summaryLine}
        />
      )}

      {others.length === 0 && summaryLine ? (
        <SummaryLine>{summaryLine}</SummaryLine>
      ) : null}
    </Stack>
  );
};

const beneficiaryPortions = z
  .array(
    z.looseObject({
      partyId: z.string().nullable().optional(),
      partyName: z.string().nullable(),
    }),
  )
  .nullish()
  .catch(null);

/** Who the line is for, as the server resolved it; empty when nobody is named. */
const beneficiaryParties = (line: ExpenseOut) =>
  (
    readRecordField(line, "effectiveBeneficiaries", beneficiaryPortions) ?? []
  ).flatMap((portion) =>
    portion.partyName
      ? [
          {
            id: portion.partyId ?? portion.partyName,
            partyId: portion.partyId ?? null,
            name: portion.partyName,
          },
        ]
      : [],
  );

/** The purchase's other lines in the shared expense table, principal first and adjustments muted. */
function SiblingExpenses({
  lines,
  displayImages,
  summaryLine,
}: {
  lines: readonly ExpenseOut[];
  displayImages: ReturnType<typeof useEntityDisplayImages>;
  summaryLine: string | null;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("expense");

  const { orderedLines, adjustmentIds } = useMemo(() => {
    const { principal, adjustments } = partitionReceiptLines(
      lines.map((line) => ({
        line,
        lineKind: fieldValueOf(line.fields.lineKind) ?? "unclassified",
      })),
    );
    return {
      orderedLines: [
        ...principal.map(({ line }) => line),
        ...adjustments.map(({ line }) => line),
      ],
      adjustmentIds: new Set<string>(adjustments.map(({ line }) => line.id)),
    };
  }, [lines]);

  const embeddedColumns = useMemo(
    () =>
      (
        entityMetadata(queryClient, "expense").summary.list.embeddedColumns ??
        []
      ).filter((column) => column !== "purchaseId"),
    [queryClient],
  );

  const imageOf = useCallback(
    (entityKind: "expense" | "ledgerParty", entityId: string) =>
      displayImages[entityDisplayImageKey({ entityKind, entityId })] ?? null,
    [displayImages],
  );

  const mostBeneficiaries = Math.max(
    1,
    ...orderedLines.map((line) => beneficiaryParties(line).length),
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ExpenseOut>((add) => {
        add(
          createImageColumn(helper, {
            imageRef: (line) => ({ entityKind: "expense", entityId: line.id }),
          }),
        );
        add(
          helper.accessor("name", {
            id: "name",
            header: "Expense",
            cell: ({ row }) => (
              <EntityRefLink entity="expense" data={row.original} />
            ),
          }),
        );
        add(
          helper.accessor(
            (line) =>
              beneficiaryParties(line)
                .map((party) => party.name)
                .join(", "),
            {
              id: "beneficiaries",
              header: "For",
              // Rows are one line high, so every name needs its own room.
              minSize: mostBeneficiaries * 110,
              cell: ({ row }) => {
                const parties = beneficiaryParties(row.original);
                if (parties.length === 0) return <NoneValue />;
                return (
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap text-foreground">
                    {parties.map((party) => (
                      <span
                        key={party.id}
                        className="inline-flex items-center gap-1"
                      >
                        <EntityIdentityMark
                          entity="ledgerParty"
                          id={party.id}
                          name={party.name}
                          displayImage={
                            party.partyId
                              ? imageOf("ledgerParty", party.partyId)
                              : null
                          }
                          size="compact"
                        />
                        <span>{party.name}</span>
                      </span>
                    ))}
                  </span>
                );
              },
            },
          ),
        );
        createEntityDisplayColumns<ExpenseOut>(
          queryClient,
          "expense",
          helper,
          createCubbyColumnCollection<ExpenseOut>((override) => {
            override(
              helper.accessor("cost", {
                id: "cost",
                header: "Cost",
                meta: { numeric: true },
                cell: ({ row }) => <LineAmount line={row.original} />,
              }),
            );
          }),
          {
            only: embeddedColumns,
            skipSpecialized: true,
          },
        ).visit(add);
      }),
    [embeddedColumns, imageOf, mostBeneficiaries, queryClient],
  );

  const workbench = useBoundedListWorkbench({
    entity: "expense",
    data: orderedLines,
    columns,
    getRowId: (row) => row.id,
  });

  return (
    // The columns hold the facts, so each row's pill is only its title.
    <RecordPillHost host="columns">
      <Stack gap="xs">
        <ListWorkbench
          model={workbench}
          mode="embedded"
          toolbarMode="none"
          showColumnMenu={false}
          ariaLabel="Other expenses in this purchase"
          getRowClassName={(row) =>
            adjustmentIds.has(row.id) ? "text-muted-foreground" : undefined
          }
        />
        {summaryLine ? <SummaryLine>{summaryLine}</SummaryLine> : null}
      </Stack>
    </RecordPillHost>
  );
}

const SummaryLine: FC<{ children: string }> = ({ children }) => (
  <p className="border-t border-[var(--border)] pt-2 text-sm text-muted-foreground">
    {children}
  </p>
);

/** A credit reads as one; a line without a cost says so. */
function LineAmount({ line }: { line: ExpenseOut }) {
  const source = (
    <SourceMoneySubtext
      sourceCurrency={line.sourceCurrency}
      sourceMinor={line.sourceCostMinor}
    />
  );
  if (line.cost == null)
    return line.sourceCurrency && line.sourceCostMinor != null ? (
      source
    ) : (
      <NoneValue />
    );
  return (
    <span className="inline-flex flex-col items-end gap-0.5 font-mono tabular-nums">
      <span className={line.cost < 0 ? "text-positive" : undefined}>
        {formatCurrency(line.cost)}
      </span>
      {source}
    </span>
  );
}

type ExpenseOut = DetailRecordOf<"expense">;
