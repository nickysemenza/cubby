import type { ReportBlock } from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useState } from "react";

import {
  LinkedTransactions,
  type LinkedAmounts,
} from "~/domains/finance/ui/linked-transactions";
import { captureRequest } from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";

import { ImportUndo } from "./import-undo";

/**
 * The transactions behind a purchase's computed settlement, in the editable ledger table (inline
 * status, date and amount edits, column menu). The status and totals, the note, the verbs and the
 * amount in each row are the report's, so the slice a split charge gave this purchase is the
 * server's wording, not one re-found here.
 */
export const PurchaseFinancialSettlement: DetailSlotComponent<"purchase"> = ({
  record: purchase,
}) => (
  <>
    <EntityReportSlot
      slot="purchase.financial-settlement"
      id={purchase.id}
      record={purchase}
      entity="purchase"
      recordsList={(block) => (
        <Transactions purchaseId={purchase.id} block={block} />
      )}
    />
    <ImportUndo key={purchase.id} id={purchase.id} />
  </>
);

function Transactions({
  purchaseId,
  block,
}: {
  purchaseId: string;
  block: Extract<ReportBlock, { kind: "records" }>;
}) {
  const [adding, setAdding] = useState(false);
  const amounts: LinkedAmounts = new Map(
    block.rows.flatMap((row) =>
      row.key !== undefined && row.trailing
        ? [[row.key, row.trailing] as const]
        : [],
    ),
  );
  return (
    <>
      <LinkedTransactions
        purchaseId={purchaseId}
        amounts={amounts}
        onAddTransaction={() => setAdding(true)}
      />
      {adding ? (
        <EntityEditDialog
          open
          onOpenChange={setAdding}
          request={captureRequest("financialTransaction", {
            purchaseId: parseShortcodeFor("purchase", purchaseId),
            ...block.newTransaction,
          })}
          onSuccess={() => setAdding(false)}
        />
      ) : null}
    </>
  );
}
