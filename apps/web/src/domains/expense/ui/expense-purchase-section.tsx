import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useQuery } from "@tanstack/react-query";
import { useMemo, type FC } from "react";
import { z } from "zod";

import { partitionReceiptLines } from "~/domains/purchase/ui/purchase-receipt-lines";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { readRecordField } from "~/entity/entity-references";
import { expense as expenseOperations } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCurrency } from "~/lib/number-format";
import { SourceMoneySubtext } from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { type PhoneRow, PhoneRows } from "~/ui/domain/phone-rows";
import { RecordList, RecordRow, RecordTotal } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { NoneValue } from "~/ui/primitives/none-value";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const SIBLING_COLUMNS = [
  { id: "date", label: "Date" },
  { id: "amount", label: "Amount" },
] as const;

// Module-level so the fallback keeps a stable reference across renders.
const NO_OTHER_EXPENSES: ExpenseOut[] = [];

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
 * The grouping is a real parent link now (`expense.purchaseId → Purchase`), not
 * a `(vendor, orderId)` string match across ledger rows — so this section shows
 * whenever there IS a purchase, not only when the vendor gave us an order id. A
 * third of vendor-bearing rows have no order id and those rows still belong to a
 * genuine transaction; under the old key they were invisible to each other, and
 * a Problems detector had to watch for lines of one order disagreeing on vendor.
 *
 * Multi-line purchases are the normal case: an aggregate row covering several
 * export lines, siblings deliberately split one-per-product, and a
 * buy-and-return pair all sit under one purchase. The server sums the purchase's
 * lines into `summaryLine`, so it doubles as the reconciliation readout the
 * import pass used to run `GROUP BY vendor, orderId` by hand for.
 */
export const ExpensePurchaseSection: FC<ExpensePurchaseSectionProps> = ({
  expense,
  operations = productionOperations,
  summaryLine = null,
}) => {
  const effectiveExpensePurchaseId = fieldValueOf(expense.fields.purchaseId);

  // Called unconditionally, before the no-purchase return below: `purchaseId` can
  // change under the same component instance (clearing a vendor detaches the
  // Expense), and a conditional hook would break the hook order when it does.
  const { data, isPending, isError, error, refetch } = useQuery(
    operations.chargeContext(expense.id),
  );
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

  // The caller only mounts this section for an Expense that has a Purchase; this keeps
  // the parent link's `params` honest rather than asserting a non-null id.
  // `purchaseId` is the purchase's shortcode (per the purchase shortcode cutover).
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

const lineKindFallback = expenseLineKindSchema.nullish().catch(null);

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

/** The purchase's other lines as a column ledger, separating taxes and discounts into a footer. */
function SiblingExpenses({
  lines,
  displayImages,
  summaryLine,
}: {
  lines: readonly ExpenseOut[];
  displayImages: ReturnType<typeof useEntityDisplayImages>;
  summaryLine: string | null;
}) {
  const { principal, adjustments } = partitionReceiptLines(
    lines.map((line) => ({
      line,
      lineKind:
        readRecordField(line, "lineKind", lineKindFallback) ?? "unclassified",
    })),
  );
  const mobile = useIsMobile();
  const imageOf = (entityKind: "expense" | "ledgerParty", entityId: string) =>
    displayImages[entityDisplayImageKey({ entityKind, entityId })] ?? null;
  const people = (line: ExpenseOut) =>
    beneficiaryParties(line).map((party) => (
      <span key={party.id} className="inline-flex items-center gap-1">
        <EntityIdentityMark
          entity="ledgerParty"
          id={party.id}
          name={party.name}
          displayImage={
            party.partyId ? imageOf("ledgerParty", party.partyId) : null
          }
          size="compact"
        />
        <span>{party.name}</span>
      </span>
    ));
  const title = (line: ExpenseOut, muted: boolean) => (
    <EntityRefLink
      displayImage={muted ? null : imageOf("expense", line.id)}
      entity="expense"
      data={line}
    />
  );

  if (mobile) {
    const phoneRow = (line: ExpenseOut, muted: boolean): PhoneRow => {
      const names = people(line);
      return {
        kind: "row",
        id: line.id,
        title: title(line, muted),
        detail: [
          ...(names.length > 0
            ? [
                {
                  id: "people",
                  node: <span className="inline-flex gap-1.5">{names}</span>,
                },
              ]
            : []),
          ...(line.date
            ? [{ id: "date", node: <DateDisplay start={line.date} /> }]
            : []),
        ],
        trailing: <LineAmount line={line} />,
      };
    };
    return (
      <RecordPillHost host="columns">
        <Stack gap="xs">
          <PhoneRows
            label="Other expenses in this purchase"
            rows={[
              ...principal.map(({ line }) => phoneRow(line, false)),
              ...adjustments.map(({ line }) => phoneRow(line, true)),
            ]}
          />
          {summaryLine ? <SummaryLine>{summaryLine}</SummaryLine> : null}
        </Stack>
      </RecordPillHost>
    );
  }

  const renderRow = (line: ExpenseOut, muted = false) => {
    const names = people(line);
    return (
      <RecordRow
        key={line.id}
        className={muted ? "text-muted-foreground" : undefined}
        // The person leads: sibling lines of one booking differ by who
        // they are for long before their titles do.
        leading={
          names.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-foreground">
              {names}
            </span>
          ) : null
        }
        primary={title(line, muted)}
        facts={[
          ...(line.date
            ? [
                {
                  id: "date",
                  label: "Date",
                  value: <DateDisplay start={line.date} />,
                },
              ]
            : []),
          {
            id: "amount",
            label: "Amount",
            className: "text-right font-mono tabular-nums",
            value: <LineAmount line={line} />,
          },
        ]}
      />
    );
  };

  return (
    // The columns hold the facts, so each row's pill is only its title.
    <RecordPillHost host="columns">
      <Stack gap="xs">
        {principal.length > 0 && (
          <RecordList
            aria-label="Other expenses in this purchase"
            columns={SIBLING_COLUMNS}
          >
            {principal.map(({ line }) => renderRow(line))}
            {adjustments.length === 0 && summaryLine ? (
              <RecordTotal>{summaryLine}</RecordTotal>
            ) : null}
          </RecordList>
        )}
        {adjustments.length > 0 && (
          <RecordList
            aria-label="Purchase adjustments"
            columns={SIBLING_COLUMNS}
          >
            {adjustments.map(({ line }) => renderRow(line, true))}
            {summaryLine ? <RecordTotal>{summaryLine}</RecordTotal> : null}
          </RecordList>
        )}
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
        {line.cost < 0
          ? `−${formatCurrency(Math.abs(line.cost))}`
          : formatCurrency(line.cost)}
      </span>
      {source}
    </span>
  );
}

type ExpenseOut = DetailRecordOf<"expense">;
