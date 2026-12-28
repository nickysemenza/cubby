import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";

import { ExpensePurchaseSection } from "./expense-purchase-section";

/**
 * The rest of this line's purchase: its sibling lines (drawn with thumbnails by the shared
 * entity link), and the verbs that act on the line. The total line under the
 * siblings and each verb's availability are the report's; nothing is
 * summed here.
 */
export const ExpenseSettlement: DetailSlotComponent<"expense"> = ({
  record: expense,
}) => (
  <EntityReportSlot
    slot="expense.settlement"
    id={expense.id}
    record={expense}
    entity="expense"
    recordsList={(block) => (
      <ExpensePurchaseSection
        expense={expense}
        summaryLine={block.footer ?? null}
      />
    )}
  />
);
