import {
  type FinancialTransactionRawOut as RawFinancialTransactionOut,
  financialTransactionRawOut as rawFinancialTransactionOut,
} from "@cubby/schemas/entity-contracts/financialTransaction";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { PurchasePaymentAccountOut } from "@cubby/schemas/purchase";
import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";

import { financialTransactionScaffold } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { listPurchasePaymentAccounts } from "~/domains/purchase/server/repo/purchase-payment-accounts";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { hasNoPaymentFound, settlementSummary } from "~/lib/settlement-summary";
import type { Database } from "~/server/db";
import {
  controlOptionLabel,
  sectionBlocks,
  sectionOut,
} from "~/server/generic/entity-report/repo/finance-section";
import { listAll } from "~/server/generic/list/repo/list-all";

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

type Settlement = RawPurchaseOut["financialReconciliation"];

/** Where payment stands, when there is an answer. A mismatch is the notice's to say. */
const statusRow = ({ status }: Settlement) => {
  if (status === "unknown" || status === "mismatch") return [];
  const option = entityFieldModels.purchase.fields
    .find((field) => field.key === "financialReconciliation")
    ?.display.valueOptions?.find((candidate) => candidate.value === status);
  return [
    {
      label: "Status",
      value: {
        type: "pill" as const,
        text: option?.label ?? status,
        color: option?.color ?? null,
      },
    },
  ];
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
  const { figures, notes } = settlementSummary(settlement);
  return sectionOut({
    rows: [
      ...(hasNoPaymentFound(settlement) ? [] : statusRow(settlement)),
      ...figures.map((figure) => ({
        label: figure.label,
        value:
          figure.amount === null
            ? { type: "text" as const, text: figure.text }
            : { type: "money" as const, amount: figure.amount },
      })),
    ],
    notes,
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

/** The bank activity and the expenses disagree, said once with the amount. */
const mismatchNote = (settlement: Settlement): ReportBlock[] => {
  const { mismatch } = settlementSummary(settlement);
  return mismatch === null
    ? []
    : [{ kind: "note", strong: true, tone: "warning", text: mismatch }];
};

/**
 * The accounts this order was paid from, wherever no transaction below names them: a member's own
 * links, or the ones its payment records point to.
 */
const paidFromBlock = (
  accounts: readonly PurchasePaymentAccountOut[],
  linked: readonly RawFinancialTransactionOut[],
): ReportBlock[] => {
  const shown = new Set<string>(linked.map((row) => row.accountId));
  const rows = accounts.filter((account) => !shown.has(account.accountId));
  return rows.length === 0
    ? []
    : [
        {
          kind: "records",
          key: "paid-from",
          title: "Paid from",
          rows: rows.map((account) => ({
            entity: "financialAccount",
            id: account.accountId,
            title: account.accountName,
            lines: [
              {
                text:
                  account.source === "link"
                    ? "Set by a member"
                    : "From the payment records",
                tone: "muted",
              },
            ],
            trailing: null,
          })),
          empty: "",
        },
      ];
};

export const purchaseFinancialSettlementReport = async (
  db: Database,
  purchaseId: PurchaseId,
  purchase: Pick<RawPurchaseOut, "id" | "financialReconciliation">,
  /** The page's reconciliation notice already gives this gap. */
  gapAlreadySaid: boolean,
): Promise<ReportBlock[]> => {
  const [linked, accounts] = await Promise.all([
    listAll((pagination) =>
      financialTransactionScaffold.read(db, {
        filters: { purchaseId: purchase.id },
        sorts: [{ orderBy: "effectiveDate", direction: "desc" }],
        pagination,
      }),
    ),
    listPurchasePaymentAccounts(db, purchaseId),
  ]);
  const transactions = linked.data.map((row) =>
    rawFinancialTransactionOut.parse(row),
  );
  return [
    ...(gapAlreadySaid ? [] : mismatchNote(purchase.financialReconciliation)),
    ...sectionBlocks(composeFinancialSettlementSection(purchase, transactions)),
    ...paidFromBlock(accounts, transactions),
  ];
};
