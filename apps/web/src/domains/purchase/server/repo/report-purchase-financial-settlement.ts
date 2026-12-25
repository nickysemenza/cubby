import {
  type FinancialTransactionRawOut as RawFinancialTransactionOut,
  financialTransactionRawOut as rawFinancialTransactionOut,
} from "@cubby/schemas/entity-contracts/financialTransaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";

import { financialTransactionScaffold } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { readItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { soleStoredValueAccount } from "~/domains/purchase-money/server/repo/stored-value-movement";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import {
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
  return {
    id: transaction.id,
    title: transaction.displayName,
    lines: [
      [
        transaction.accountName,
        transaction.status,
        transaction.postedDate ?? transaction.transactionDate,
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
  stored: Awaited<ReturnType<typeof missingStoredPayment>>,
) => {
  const settlement = purchase.financialReconciliation;
  const { expectedRemainder, postedTotal, projectedTotal } = settlement;
  const open = (expectedRemainder ?? 0) + postedTotal - projectedTotal;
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
      ...(stored ? [stored.note] : []),
      "Only posted transactions confirm payment. Expense lines determine spend.",
    ],
    newTransaction: stored?.payment ?? (open > 0 ? { amount: open } : {}),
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

/** What the order page says stored value paid, until the member added that
 * payment. The card can have paid the same amount. */
async function missingStoredPayment(
  db: Database,
  id: PurchaseId,
  ledgerPartyId: LedgerPartyId | undefined,
  { expectedRemainder, postedTotal }: RawPurchaseOut["financialReconciliation"],
  paid: readonly (number | null)[],
) {
  const { receipt } =
    (await readItemizations(db, id)).find(({ undone }) => !undone) ?? {};
  if (!receipt?.stored || expectedRemainder === 0) return null;
  const { minor, label, date: transactionDate } = receipt.stored;
  const amount = minor / 100;
  const isHalf = (expectedRemainder ?? 0) + postedTotal === 2 * amount;
  if (paid.filter((each) => each === amount).length > Number(isHalf))
    return null;
  const vendorId = parseEntityId("vendor", receipt.effectiveVendorId);
  const own =
    ledgerPartyId &&
    (await soleStoredValueAccount(db, { vendorId, ledgerPartyId }));
  return {
    note: `The page says ${formatCurrency(amount, 2, { fixedCents: true })} was paid with “${label}”. Add that payment, or undo if it was a discount.`,
    payment: {
      amount,
      status: "posted" as const,
      transactionDate,
      ...(own?.kind === "one" && {
        accountId: parseShortcodeFor("financialAccount", own.account.shortcode),
      }),
    },
  };
}

export const purchaseFinancialSettlementReport = async (
  db: Database,
  purchase: Pick<RawPurchaseOut, "id" | "financialReconciliation">,
  id: PurchaseId,
  viewerId: LedgerPartyId | undefined,
) => {
  const purchaseId = purchase.id;
  const linked = await listAll((pagination) =>
    financialTransactionScaffold.read(db, {
      filters: { purchaseId },
      sorts: [{ orderBy: "effectiveDate", direction: "desc" }],
      pagination,
    }),
  );
  const rows = linked.data.map((row) => rawFinancialTransactionOut.parse(row));
  const stored = await missingStoredPayment(
    db,
    id,
    viewerId,
    purchase.financialReconciliation,
    rows
      .filter(({ status }) => status !== "void")
      .map((row) => linkedItem(purchaseId, row).amount),
  );
  return sectionBlocks(
    composeFinancialSettlementSection(purchase, rows, stored),
  );
};
