import {
  type FinancialTransactionRawOut as RawFinancialTransactionOut,
  financialTransactionRawOut as rawFinancialTransactionOut,
} from "@cubby/schemas/entity-contracts/financialTransaction";
import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";

import { financialTransactionScaffold } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import {
  controlOptionLabel,
  optionColor,
  sectionBlocks,
  sectionOut,
} from "~/server/generic/entity-report/repo/finance-section";
import { listAll } from "~/server/generic/list/repo/list-all";
import { settlementLabel } from "~/server/generic/list/repo/list-display-labels";

/**
 * Scoped to one purchase, the slice is the honest figure — the full charge settled several
 * orders, and showing it here would overstate what this one received. The whole amount stays
 * beside it so the split is legible.
 */
const linkedItem = (
  purchaseId: string,
  transaction: RawFinancialTransactionOut,
) => {
  const slice =
    transaction.allocations.length > 1
      ? transaction.allocations.find(
          (allocation) => allocation.purchaseId === purchaseId,
        )
      : undefined;
  const day = transaction.postedDate ?? transaction.transactionDate;
  return {
    id: transaction.id,
    title: transaction.displayName,
    lines: [
      [
        transaction.accountName,
        controlOptionLabel(
          "financialTransaction",
          "status",
          transaction.status,
        ),
        day === null ? null : formatCalendarDay(day, "dateShort"),
      ]
        .filter(Boolean)
        .join(" · "),
    ],
    amount: slice?.amount ?? transaction.amount,
    amountNote: slice ? `of ${formatCurrency(transaction.amount)}` : null,
    badge: null,
    link: {
      entity: "financialTransaction" as const,
      id: transaction.id,
      label: null,
    },
    disabledReason: null,
  };
};

/**
 * The transaction evidence behind a computed settlement. Evidence only: nothing here moves spend,
 * and the one verb opens a review that allocates only on an explicit, validated save.
 */
const composeFinancialSettlementSection = (
  purchase: Pick<RawPurchaseOut, "id" | "financialReconciliation">,
  linked: readonly RawFinancialTransactionOut[],
) => {
  const settlement = purchase.financialReconciliation;
  return sectionOut({
    rows: [
      {
        label: "Status",
        value: {
          type: "pill",
          text: settlementLabel(settlement),
          color: optionColor(
            "purchase",
            "financialReconciliation",
            settlement.status,
          ),
        },
      },
      {
        label: "Posted",
        value: { type: "money", amount: settlement.postedTotal },
      },
      {
        label: "Linked bank total",
        value: { type: "money", amount: settlement.projectedTotal },
      },
      ...(settlement.expectedRemainder === 0
        ? []
        : [
            {
              label: "Expected remainder",
              value:
                settlement.expectedRemainder == null
                  ? { type: "text" as const, text: "Pricing incomplete" }
                  : {
                      type: "money" as const,
                      amount: settlement.expectedRemainder,
                    },
            },
          ]),
      ...(settlement.status !== "mismatch" || settlement.delta == null
        ? []
        : [
            {
              label: "Delta",
              value: { type: "money" as const, amount: settlement.delta },
            },
          ]),
    ],
    notes: [
      "Only posted transactions confirm payment. Expense lines determine spend.",
    ],
    items: linked.map((transaction) => linkedItem(purchase.id, transaction)),
    emptyText:
      "No linked transactions. An unmatched amount does not establish a balance due or identify who paid.",
    actions: [
      {
        id: "matchStatement",
        label: "Match statement activity",
        scope: "section",
        disabledReason: null,
      },
    ],
  });
};

export const purchaseFinancialSettlementReport = async (
  db: Database,
  purchase: Pick<RawPurchaseOut, "id" | "financialReconciliation">,
) => {
  const purchaseId = purchase.id;
  const linked = await listAll((pagination) =>
    financialTransactionScaffold.read(db, {
      filters: { purchaseId },
      sorts: [{ orderBy: "effectiveDate", direction: "desc" }],
      pagination,
    }),
  );
  return sectionBlocks(
    composeFinancialSettlementSection(
      purchase,
      linked.data.map((row) => rawFinancialTransactionOut.parse(row)),
    ),
  );
};
