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
import {
  paymentsByAccountKind,
  readItemizations,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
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
    newTransaction: stored?.payment,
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

/** What the order page says stored value paid, until such an account paid it.
 * Another payment of that amount can be it, so then the form starts empty. */
async function missingStoredPayment(
  db: Database,
  id: PurchaseId,
  ledgerPartyId: LedgerPartyId | undefined,
) {
  const { receipt } =
    (await readItemizations(db, id)).find(({ undone }) => !undone) ?? {};
  if (!receipt?.stored) return null;
  const { minor, label, date: transactionDate } = receipt.stored;
  const amount = minor / 100;
  const same = (await paymentsByAccountKind(db, id)).filter(
    (paid) => Number(paid.minor) === minor && paid.status !== "void",
  );
  if (same.some(({ kind }) => kind === "stored_value")) return null;
  const vendorId = parseEntityId("vendor", receipt.effectiveVendorId);
  const own =
    ledgerPartyId &&
    (await soleStoredValueAccount(db, { vendorId, ledgerPartyId }));
  const accountId =
    own?.kind === "one"
      ? parseShortcodeFor("financialAccount", own.account.shortcode)
      : undefined;
  return {
    note: `The page says ${formatCurrency(amount, 2, { fixedCents: true })} was paid with “${label}”. Add that payment, or undo if it was a discount.`,
    payment: same.length
      ? undefined
      : {
          amount,
          status: "posted" as const,
          transactionDate,
          accountId,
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
  const { expectedRemainder } = purchase.financialReconciliation;
  return sectionBlocks(
    composeFinancialSettlementSection(
      purchase,
      linked.data.map((row) => rawFinancialTransactionOut.parse(row)),
      expectedRemainder === 0
        ? null
        : await missingStoredPayment(db, id, viewerId),
    ),
  );
};
