import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useState } from "react";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import { LinkedTransactions } from "~/domains/finance/ui/linked-transactions";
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
import { TableCellWorkbench } from "~/ui/data-ink/table/table-cell-workbench";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ImportUndo } from "./import-undo";
import { MatchStatementButton } from "./match-statement";

type FinancialPurchase = Pick<ListRowOf<"purchase">, "id" | "fields">;
export function FinancialSettlementStatus({
  purchase,
}: {
  purchase: FinancialPurchase;
}) {
  const settlement = fieldValueOf(purchase.fields.financialReconciliation);
  if (!settlement) return null;
  return (
    <FieldEnumValue
      entity="purchase"
      field="financialReconciliation"
      value={settlement.status}
    >
      {(label) => `${label} · ${settlement.transactionCount}`}
    </FieldEnumValue>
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
          {formatCurrency(settlement.postedTotal, 2, { fixedCents: true })}
        </span>
      </Row>
      <Row align="center" justify="between">
        <span className="text-sm text-muted-foreground">Linked bank total</span>
        <span className="font-mono tabular-nums">
          {formatCurrency(settlement.projectedTotal, 2, { fixedCents: true })}
        </span>
      </Row>
      {settlement.expectedRemainder !== 0 && (
        <Row align="center" justify="between">
          <span className="text-sm text-muted-foreground">
            Expected remainder
          </span>
          <span className="font-mono tabular-nums">
            {settlement.expectedRemainder == null
              ? "Pricing incomplete"
              : formatCurrency(settlement.expectedRemainder, 2, {
                  fixedCents: true,
                })}
          </span>
        </Row>
      )}
      {settlement.pendingShipmentAmount != null && (
        <p className="text-sm text-muted-foreground">
          {formatCurrency(settlement.pendingShipmentAmount, 2, {
            fixedCents: true,
          })}{" "}
          of the remainder is pending at the bank.
        </p>
      )}
      {settlement.status === "mismatch" && settlement.delta != null && (
        <Row align="center" justify="between">
          <span className="text-sm text-muted-foreground">Delta</span>
          <span className="font-mono tabular-nums">
            {formatCurrency(settlement.delta, 2, { fixedCents: true })}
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
      {settlement.transactionCount === 0 && (
        <ImportUndo key={purchase.id} id={purchase.id} />
      )}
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
