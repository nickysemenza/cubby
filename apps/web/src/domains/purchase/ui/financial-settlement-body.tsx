import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import {
  LinkedTransactions,
  type LinkedAmounts,
} from "~/domains/finance/ui/linked-transactions";
import { CreateDialogAction } from "~/entity/editing/create-dialog-action";
import { captureRequest } from "~/entity/editing/editor-requests";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { Row } from "~/ui/surfaces/row";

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
      recordsList={(block) => {
        const amounts: LinkedAmounts = new Map(
          block.rows.flatMap((row) =>
            row.key !== undefined && row.trailing
              ? [[row.key, row.trailing] as const]
              : [],
          ),
        );
        return (
          <>
            <Row justify="end">
              <CreateDialogAction
                request={captureRequest("financialTransaction", {
                  purchaseId: parseShortcodeFor("purchase", purchase.id),
                  ...block.newTransaction,
                })}
              >
                Add transaction
              </CreateDialogAction>
            </Row>
            <LinkedTransactions purchaseId={purchase.id} amounts={amounts} />
          </>
        );
      }}
    />
    <ImportUndo key={purchase.id} id={purchase.id} />
  </>
);
