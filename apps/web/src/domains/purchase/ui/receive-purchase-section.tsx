import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useState, type FC } from "react";

import { ReceiveExpenseDialog } from "~/domains/expense/ui/receive-expense-dialog";
import { VerbButton } from "~/entity/actions/action-verb-ui";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import {
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { formatCount } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const PAGE_SIZE = 100;

/**
 * Receive from the Purchase: every Product line opens the same per-line dialog,
 * because importing never counted these units. The dialog shows existing and
 * possibly-duplicate stock first and writes nothing until the operator confirms
 * additional units arrived.
 */
export const PurchaseReceiving: DetailSlotComponent<"purchase"> = ({
  record: purchase,
  place,
}) => {
  const lines = useAllEntityRecords("expense", {
    filters: { purchaseId: purchase.id, productPresenceFilter: "has" },
    pagination: { pageIndex: 0, pageSize: PAGE_SIZE },
  });
  const [receiving, setReceiving] = useState<ReceivableLine | null>(null);
  const receivable = lines.records.flatMap((line) => {
    const productId = fieldValueOf(line.fields.productId);
    return productId ? [{ line, productId }] : [];
  });
  useReportSectionLoad(
    place,
    lines.isLoading
      ? { state: "pending" }
      : lines.error
        ? {
            state: "error",
            error: lines.error,
            retry: () => void lines.refetch(),
          }
        : {
            state: receivable.length ? "ready" : "empty",
            count: receivable.length,
            summary: `${countLabel(receivable.length, "line")} with a product`,
          },
  );
  if (lines.isLoading) return <LoadingLine label="Loading lines…" />;
  if (lines.error) return <QueryError query={lines} title="purchase lines" />;
  if (!receivable.length)
    return (
      <EmptyState size="inline">
        No line on this purchase names a product to receive.
      </EmptyState>
    );
  return (
    <Stack gap="sm">
      <Description size="xs">
        Importing a purchase never counts stock. Receive a line only for units
        that actually arrived.
      </Description>
      <div className="divide-y divide-border/60 border-y border-border/60">
        {receivable.map((entry) => (
          <ReceiveLine
            key={entry.line.id}
            entry={entry}
            onReceive={setReceiving}
          />
        ))}
      </div>
      {lines.totalCount != null && lines.totalCount > lines.records.length ? (
        <Description size="xs">
          Showing {formatCount(lines.records.length)} of{" "}
          {formatCount(lines.totalCount)} lines with a product.
        </Description>
      ) : null}
      {receiving ? (
        <ReceiveExpenseDialog
          open
          onOpenChange={(next) => {
            if (!next) setReceiving(null);
          }}
          productId={receiving.productId}
          productName={receiving.line.productName ?? receiving.productId}
          expenseName={receiving.line.name}
          expenseId={receiving.line.id}
        />
      ) : null}
    </Stack>
  );
};

const ReceiveLine: FC<{
  entry: ReceivableLine;
  onReceive: (entry: ReceivableLine) => void;
}> = ({ entry, onReceive }) => {
  const { line, productId } = entry;
  return (
    <Row
      align="center"
      justify="between"
      gap="sm"
      wrap
      className="px-2 py-1.5 transition-colors hover:bg-muted/40"
    >
      <span className="flex min-w-0 grow basis-48 flex-wrap items-center gap-1.5 text-sm wrap-anywhere">
        {line.name !== line.productName ? (
          <>
            <span>{line.name}</span>
            <span aria-hidden="true" className="text-muted-foreground">
              ·
            </span>
          </>
        ) : null}
        <EntityRefLink
          entity="product"
          id={productId}
          name={line.productName}
        />
      </span>
      <VerbButton verb="receive" onClick={() => onReceive(entry)} />
    </Row>
  );
};

type ExpenseOut = ListRowOf<"expense">;
type ReceivableLine = { line: ExpenseOut; productId: ProductShortcode };
