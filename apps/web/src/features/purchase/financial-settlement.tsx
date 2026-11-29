import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { fieldEnumOptions } from "~/entity/display/enum-field-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import {
  captureRequest,
  financialTransactionEditRequest,
} from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import { formatFieldProvenance } from "~/entity/fields/field-provenance";
import { useEntityMetadata } from "~/entity/metadata";
import { formatCurrency } from "~/lib/number-format";
import { TableCellWorkbench } from "~/ui/data-table/table-cell-workbench";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Description } from "~/ui/text/description";
import { EnumPill } from "~/ui/text/enum-pill";

import { LinkedTransactions } from "../finance/linked-transactions";
import { MatchStatementButton } from "./match-statement";

type FinancialPurchase = Pick<ListRowOf<"purchase">, "id" | "fields">;
export function FinancialSettlementStatus({
  purchase,
}: {
  purchase: FinancialPurchase;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("purchase");
  const settlement = fieldValueOf(purchase.fields.financialReconciliation);
  if (!settlement) return null;
  const option = fieldEnumOptions(
    queryClient,
    "purchase",
    "financialReconciliation",
  ).find((candidate) => candidate.value === settlement.status);
  return (
    <EnumPill
      stage={option?.stage}
      optionRole={option?.role}
      glyph={option?.glyph}
      color={option?.color ?? "var(--slate)"}
    >
      {option?.label ?? settlement.status} · {settlement.transactionCount}
    </EnumPill>
  );
}
function FinancialSettlement({
  purchase,
  onAddTransaction,
  onEditTransaction,
}: {
  purchase: FinancialPurchase;
  onAddTransaction?: () => void;
  onEditTransaction?: (transaction: FinancialTransactionOut) => void;
}) {
  const settlement = fieldValueOf(purchase.fields.financialReconciliation);
  if (!settlement) return null;
  return (
    <Stack gap="sm">
      <Row align="center" justify="between">
        <FinancialSettlementStatus purchase={purchase} />
        <span className="font-mono text-sm tabular-nums">
          {settlement.transactionCount} entries
        </span>
      </Row>
      <Row align="center" justify="between">
        <span className="text-sm text-muted-foreground">Posted</span>
        <span className="font-mono tabular-nums">
          {formatCurrency(settlement.postedTotal)}
        </span>
      </Row>
      <Row align="center" justify="between">
        <span className="text-sm text-muted-foreground">Projected</span>
        <span className="font-mono tabular-nums">
          {formatCurrency(settlement.projectedTotal)}
        </span>
      </Row>
      {settlement.delta != null && (
        <Row align="center" justify="between">
          <span className="text-sm text-muted-foreground">Delta</span>
          <span className="font-mono tabular-nums">
            {formatCurrency(settlement.delta)}
          </span>
        </Row>
      )}
      <Description size="xs">
        Settlement amounts are evidence only. Expense lines remain Cubby&apos;s
        only source of spend.
      </Description>
      <LinkedTransactions
        purchaseId={purchase.id}
        onAddTransaction={onAddTransaction}
        onEditTransaction={onEditTransaction}
      />
      <MatchStatementButton purchaseId={purchase.id} />
    </Stack>
  );
}

export function financialTransactionCaptureRequestForPurchase(
  purchaseId: string,
): EntityEditDialogRequest<"financialTransaction"> {
  return captureRequest("financialTransaction", {
    purchaseId: parseShortcodeFor("purchase", purchaseId),
  });
}

/** Inspect and manage the transaction evidence behind a computed settlement. */
export function FinancialSettlementCell({
  purchase,
}: {
  purchase: FinancialPurchase;
}) {
  const metadata = useEntityMetadata("purchase");
  const settlementField = metadata.fields.fields.find(
    (field) => field.key === "financialReconciliation",
  );
  if (!settlementField?.provenance)
    throw new Error("Purchase financial settlement requires provenance");
  const settlementProvenanceDescription = formatFieldProvenance(
    settlementField.provenance,
  );
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [dialogRequest, setDialogRequest] =
    useState<EntityEditDialogRequest<"financialTransaction"> | null>(null);

  const launch = (request: EntityEditDialogRequest<"financialTransaction">) => {
    setWorkbenchOpen(false);
    setDialogRequest(request);
  };

  return (
    <>
      <TableCellWorkbench
        title="Financial settlement"
        description={settlementProvenanceDescription}
        summary={<FinancialSettlementStatus purchase={purchase} />}
        open={workbenchOpen}
        onOpenChange={setWorkbenchOpen}
      >
        <FinancialSettlement
          purchase={purchase}
          onAddTransaction={() =>
            launch(financialTransactionCaptureRequestForPurchase(purchase.id))
          }
          onEditTransaction={(transaction) =>
            launch(financialTransactionEditRequest(transaction))
          }
        />
      </TableCellWorkbench>
      {dialogRequest ? (
        <EntityEditDialog
          open
          onOpenChange={(open) => {
            if (!open) setDialogRequest(null);
          }}
          request={dialogRequest}
          onSuccess={() => setDialogRequest(null)}
        />
      ) : null}
    </>
  );
}

type FinancialTransactionOut = ListRowOf<"financialTransaction">;
