import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useQuery } from "@tanstack/react-query";
import { useState, type FC } from "react";

import { ReceiveExpenseDialog } from "~/domains/expense/ui/receive-expense-dialog";
import { VerbButton } from "~/entity/actions/action-verb-ui";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
import { useSectionEmpty } from "~/ui/data-ink/table/detail-section-state";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const PAGE_SIZE = 100;

/**
 * Receive from the Purchase: every Product line opens the same per-line dialog,
 * so the "arrived" finding's instruction is true. Importing never counted
 * these units; the dialog shows existing and possibly-duplicate stock first
 * and writes nothing until the operator confirms additional units arrived.
 */
export const PurchaseReceiving: DetailSlotComponent<"purchase"> = ({
  record: purchase,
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
  useSectionEmpty(lines.isSuccess && receivable?.length === 0);
  if (lines.isPending) return <StatusText>Loading lines…</StatusText>;
  if (lines.isError)
    return (
      <InlineLoadFailure
        title="purchase lines"
        error={lines.error}
        onRetry={() => void lines.refetch()}
      />
    );
  if (!receivable?.length)
    return (
      <Description size="xs">
        No line on this purchase names a Product to receive.
      </Description>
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
