import {
  LinkedTransactions,
  type LinkedAmounts,
} from "~/domains/finance/ui/linked-transactions";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { ImportUndo } from "~/entity/entity-detail/import-undo";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";

import { ReportTable } from "./report-phone-rows";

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
      raiseWarnings
      recordsList={(block) => {
        // The accounts it was paid from keep the plain list.
        if (block.key === "paid-from") return undefined;
        const amounts: LinkedAmounts = new Map(
          block.rows.flatMap((row) =>
            row.key !== undefined && row.trailing
              ? [[row.key, row.trailing] as const]
              : [],
          ),
        );
        return (
          <ReportTable block={block} label="Linked transactions">
            <LinkedTransactions purchaseId={purchase.id} amounts={amounts} />
          </ReportTable>
        );
      }}
    />
    <ImportUndo key={purchase.id} id={purchase.id} />
  </>
);
