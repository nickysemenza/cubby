import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/shared/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useState, type FC } from "react";

import { VerbButton } from "~/entity/actions/action-verb-ui";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
import { ReceiveExpenseDialog } from "~/features/expense/receive-expense-dialog";
import {
  useSectionDigest,
  useSectionEmpty,
} from "~/ui/data-table/detail-section-state";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Description } from "~/ui/text/description";
import { StatusText } from "~/ui/text/status-text";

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
  useSectionDigest(
    receivable?.length
      ? `${countLabel(receivable.length, "Product line")} to receive`
      : undefined,
  );
  if (lines.isPending) return <StatusText>Loading lines…</StatusText>;
  if (lines.isError)
    return <StatusText tone="destructive">{lines.error.message}</StatusText>;
  const productLines = lines.data.items.filter((line) => {
    const effectiveLineProductId = fieldValueOf(line.fields.productId);
    return effectiveLineProductId;
  });
  if (productLines.length === 0)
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
      {productLines.map((line) => (
        <ReceiveLine key={line.id} line={line} onReceive={setReceiving} />
      ))}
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
}> = ({ line, onReceive }) => (
  <Row align="center" justify="between" gap="sm" wrap>
    <span className="min-w-0 text-sm">
      {line.name}
      {line.productName ? (
        <span className="text-muted-foreground"> · {line.productName}</span>
      ) : null}
    </span>
    <VerbButton verb="receive" onClick={() => onReceive(line)} />
  </Row>
);

type ExpenseOut = ListRowOf<"expense">;
