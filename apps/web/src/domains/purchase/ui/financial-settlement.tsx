import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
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
import { ImportUndo } from "~/entity/entity-detail/import-undo";
import { formatFieldProvenance } from "~/entity/fields/field-provenance";
import { useEntityMetadata } from "~/entity/metadata";
import { formatCurrency } from "~/lib/number-format";
import { settlementSummary } from "~/lib/settlement-summary";
import { TableCellWorkbench } from "~/ui/data-ink/table/table-cell-workbench";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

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
      {(label) =>
        settlement.transactionCount === 0
          ? label
          : `${label} · ${settlement.transactionCount}`
      }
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
  const { mismatch, figures, notes } = settlementSummary(settlement);
  return (
    <Stack gap="sm">
      <Row align="center" justify="between">
        <FinancialSettlementStatus purchase={purchase} />
        <span className="font-mono text-sm tabular-nums">
          {countLabel(settlement.transactionCount, "entry")}
        </span>
      </Row>
      {mismatch ? <p className="text-sm text-warning-ink">{mismatch}</p> : null}
      {figures.map((figure) => (
        <Row key={figure.label} align="center" justify="between">
          <span className="text-sm text-muted-foreground">{figure.label}</span>
          {figure.amount === null ? (
            <span>{figure.text}</span>
          ) : (
            <span className="font-mono tabular-nums">
              {formatCurrency(figure.amount, 2, { fixedCents: true })}
            </span>
          )}
        </Row>
      ))}
      {notes.map((note) => (
        <Description key={note} size="xs">
          {note}
        </Description>
      ))}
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
