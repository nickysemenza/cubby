import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useState, type FC } from "react";

import { ReceiveExpenseDialog } from "~/domains/expense/ui/receive-expense-dialog";
import { VerbButton } from "~/entity/actions/action-verb-ui";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import {
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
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
  const lines = useQuery(
    entityListFor("expense").queryOptions({
      filters: { purchaseId: purchase.id },
      pagination: { pageIndex: 0, pageSize: PAGE_SIZE },
    }),
  );
  const [receiving, setReceiving] = useState<ExpenseOut | null>(null);
  const receivable = lines.data?.items.filter((line) =>
    fieldValueOf(line.fields.productId),
  );
  useReportSectionLoad(
    place,
    lines.isPending
      ? { state: "pending" }
      : lines.isError
        ? {
            state: "error",
            error: lines.error,
            retry: () => void lines.refetch(),
          }
        : {
            state: receivable?.length ? "ready" : "empty",
            count: receivable?.length ?? 0,
            summary: `${countLabel(receivable?.length ?? 0, "line")} with a product`,
          },
  );
  if (lines.isPending) return <LoadingLine label="Loading lines…" />;
  if (lines.isError) return <QueryError query={lines} title="purchase lines" />;
  if (!receivable?.length)
    return (
      <EmptyState size="inline">
        No line on this purchase names a product to receive.
      </EmptyState>
    );
  const receivingProductId = receiving
    ? fieldValueOf(receiving.fields.productId)
    : null;
  return (
    <Stack gap="sm">
      <Description size="xs">
        Importing a purchase never counts stock. Receive a line only for units
        that actually arrived.
      </Description>
      <div className="divide-y divide-border">
        {receivable.map((line) => (
          <ReceiveLine key={line.id} line={line} onReceive={setReceiving} />
        ))}
      </div>
      {receiving && receivingProductId ? (
        <ReceiveExpenseDialog
          open
          onOpenChange={(next) => {
            if (!next) setReceiving(null);
          }}
          productId={receivingProductId}
          productName={receiving.productName ?? receivingProductId}
          expenseName={receiving.name}
          expenseId={receiving.id}
        />
      ) : null}
    </Stack>
  );
};

const ReceiveLine: FC<{
  line: ExpenseOut;
  onReceive: (line: ExpenseOut) => void;
}> = ({ line, onReceive }) => {
  const productId = fieldValueOf(line.fields.productId);
  return (
    <Row align="center" justify="between" gap="sm" wrap className="py-1.5">
      <span className="flex min-w-0 grow basis-48 flex-wrap items-center gap-1.5 text-sm wrap-anywhere">
        {line.name !== line.productName ? line.name : null}
        {productId ? (
          <EntityRefLink
            entity="product"
            id={productId}
            name={line.productName}
          />
        ) : (
          line.productName
        )}
      </span>
      <VerbButton verb="receive" onClick={() => onReceive(line)} />
    </Row>
  );
};

type ExpenseOut = ListRowOf<"expense">;
