import type { DataQualityGap } from "@cubby/schemas/data-quality";
import { expenseRawOut } from "@cubby/schemas/entity-contracts/expense";
import type {
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import {
  EXPENSE_LINE_KIND_LABELS,
  isPurchaseAdjustmentExpense,
} from "@cubby/schemas/expense-line-kind";
import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import {
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import type {
  PurchaseReceiptLine,
  PurchaseReceiptOut,
  PurchaseReconciliation,
} from "@cubby/schemas/purchase";
import { rawPurchaseOut } from "@cubby/schemas/purchase-raw-read";
import {
  EFFECTIVE_DELIVERY_STATUS_OPTIONS,
  type EffectiveDeliveryStatus,
} from "@cubby/schemas/shipment-fields";
import type { SpendingCategoryAllocation } from "@cubby/schemas/spending-classification";
import { and, eq } from "drizzle-orm";

import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { hasNoPaymentFound, NO_PAYMENT_FOUND } from "~/lib/settlement-summary";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { shipment as shipmentTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { listAll } from "~/server/generic/list/repo/list-all";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type ReceiptTone = PurchaseReceiptOut["payment"]["tone"];
type ReportFigure = Extract<ReportBlock, { kind: "stats" }>["figures"][number];

const GAP_MISSING_FACTS: Record<string, string> = {
  product_brand: "brand",
  product_external_id: "identifier",
  product_image: "photo",
  product_display_image: "photo",
  product_category: "product category",
  expense_cost: "price",
  expense_quantity: "quantity",
};

const SETTLEMENT_STATUS_STYLE: Record<
  FinancialReconciliationSummary["status"],
  { statusLabel: string; tone: ReceiptTone }
> = {
  match: { statusLabel: "Settled", tone: "positive" },
  partly_settled: { statusLabel: "Partly settled", tone: "warning" },
  mismatch: { statusLabel: "Payment mismatch", tone: "destructive" },
  pending: { statusLabel: "Payment unconfirmed", tone: "muted" },
  unknown: { statusLabel: "Payment unconfirmed", tone: "muted" },
};

const RECONCILIATION_COPY = {
  match: {
    tone: "positive" as ReceiptTone,
    dir: null,
    summary: "The expenses add up to the stated total.",
  },
  refund_adjusted: {
    tone: "muted" as ReceiptTone,
    dir: ["under", "over"] as const,
    summary: "Refunds explain the difference from the stated total.",
  },
  mismatch: {
    tone: "warning" as ReceiptTone,
    dir: ["short of", "over"] as const,
    summary:
      "The expenses don't match the stated total. Check the expenses, stated total, and any refunds.",
  },
};

const LIST_FORMAT = new Intl.ListFormat("en", {
  style: "long",
  type: "conjunction",
});
const formatMoney2 = (amount: number) =>
  formatCurrency(amount, 2, { fixedCents: true });

interface PurchaseReceiptExpenseInput {
  id: string;
  name: string;
  cost: number | null;
  lineKind: string | null;
  date: string | null;
  future: boolean;
  printedQuantity: number | null;
  productQuantity: number | null;
  productQuantityUnit: string | null;
  product: { id: string; name: string } | null;
  project: { id: string; name: string } | null;
  spendingCategoryName: string | null;
  spendingCategorySuggested: boolean;
  spendingCategoryAllocations: readonly SpendingCategoryAllocation[];
  expenseGaps: readonly DataQualityGap[];
  productGaps: readonly DataQualityGap[];
}

interface PurchaseReceiptSourceInput {
  purchaseId: PurchaseShortcode;
  purchaseDate: string | null;
  statedTotal: number | null;
  expenseTotal: number | null;
  expenseCount: number;
  unpricedExpenseCount: number;
  incurredExpenseCount: number | null;
  unpricedIncurredExpenseCount: number | null;
  reconciliation: PurchaseReconciliation;
  financialReconciliation: FinancialReconciliationSummary | null;
  effectiveDeliveryStatus: EffectiveDeliveryStatus | null;
  hasShipments: boolean;
  expenses: readonly PurchaseReceiptExpenseInput[];
}

function missingFactForCheck(check: string): string | null {
  return GAP_MISSING_FACTS[check] ?? null;
}

function mapReceiptGaps(gaps: readonly DataQualityGap[]) {
  return gaps
    .filter((gap) => gap.message.trim().length > 0)
    .map((gap) => ({
      check: gap.check,
      message: gap.message,
      missingFact: missingFactForCheck(gap.check),
    }));
}

export function formatReceiptGapSummary(
  gaps: ReadonlyArray<{ missingFact: string | null; message: string }>,
): string | null {
  if (gaps.length === 0) return null;
  const facts = [
    ...new Set(
      gaps.map((g) => g.missingFact).filter((f): f is string => f !== null),
    ),
  ];
  const other = new Set(
    gaps.filter((g) => g.missingFact === null).map((g) => g.message),
  ).size;
  if (facts.length === 0)
    return other === 1 ? "1 record gap" : `${formatCount(other)} record gaps`;
  const missing = `Missing ${LIST_FORMAT.format(facts)}`;
  return other === 0 ? missing : `${missing} · +${formatCount(other)}`;
}

function buildReceiptCategories(
  expense: PurchaseReceiptExpenseInput,
): PurchaseReceiptLine["categories"] {
  const entries =
    expense.spendingCategoryAllocations.length > 0
      ? expense.spendingCategoryAllocations.map((a) => ({
          name: a.spendingCategoryName ?? "Uncategorized",
          suggested: a.suggested === true,
          amount: a.amount,
          incomplete: a.incomplete,
          showAmount:
            expense.spendingCategoryAllocations.length > 1 ||
            a.incomplete ||
            (a.amount !== null && a.amount !== expense.cost),
        }))
      : expense.spendingCategoryName
        ? [
            {
              name: expense.spendingCategoryName,
              suggested: expense.spendingCategorySuggested,
              amount: null,
              incomplete: false,
              showAmount: false,
            },
          ]
        : [];
  return entries.map(({ name, suggested, amount, incomplete, showAmount }) => ({
    name,
    suggested,
    amount,
    incomplete,
    label: [
      name,
      showAmount
        ? amount !== null
          ? formatMoney2(amount).replace("−$", "−\u2060$")
          : incomplete
            ? "Unpriced share"
            : null
        : null,
      suggested ? "Suggested" : null,
      incomplete ? "Allocation incomplete" : null,
    ]
      .filter(Boolean)
      .join(" · "),
  }));
}

function buildReceiptLine(
  expense: PurchaseReceiptExpenseInput,
  purchaseDate: string | null,
): PurchaseReceiptLine {
  const expenseGaps = mapReceiptGaps(expense.expenseGaps);
  const productGaps = mapReceiptGaps(expense.productGaps);
  const quantityLabel =
    expense.productQuantity !== null
      ? `${formatCount(expense.productQuantity)}${expense.productQuantityUnit ? ` ${expense.productQuantityUnit}` : ""}`
      : expense.printedQuantity !== null
        ? formatCount(expense.printedQuantity)
        : null;
  return {
    id: parseShortcodeFor("expense", expense.id),
    title: expense.name,
    isAdjustment: isPurchaseAdjustmentExpense({
      lineKind: expense.lineKind as Parameters<
        typeof isPurchaseAdjustmentExpense
      >[0]["lineKind"],
    }),
    lineKind: expense.lineKind,
    lineKindLabel:
      expense.lineKind && expense.lineKind in EXPENSE_LINE_KIND_LABELS
        ? EXPENSE_LINE_KIND_LABELS[
            expense.lineKind as keyof typeof EXPENSE_LINE_KIND_LABELS
          ]
        : null,
    cost: expense.cost,
    formattedCost: expense.cost !== null ? formatMoney2(expense.cost) : null,
    quantityLabel,
    date: expense.date,
    otherDayLabel:
      expense.date && expense.date !== purchaseDate
        ? formatCalendarDay(expense.date, "dateShort")
        : null,
    planned: expense.future,
    plannedNote: expense.future
      ? "Planned · Excluded from expense total"
      : null,
    product: expense.product
      ? {
          id: parseShortcodeFor("product", expense.product.id),
          title: expense.product.name,
          shortenedLabel:
            expense.product.name.toLowerCase() === expense.name.toLowerCase()
              ? "Product"
              : expense.product.name,
        }
      : null,
    project: expense.project
      ? { id: expense.project.id, title: expense.project.name }
      : null,
    categories: buildReceiptCategories(expense),
    expenseGaps,
    productGaps,
    gapSummary: formatReceiptGapSummary([...expenseGaps, ...productGaps]),
  };
}

function resolvePricingSummary(input: PurchaseReceiptSourceInput) {
  const hasIncurred =
    input.incurredExpenseCount !== null &&
    input.unpricedIncurredExpenseCount !== null;
  if (hasIncurred && input.incurredExpenseCount === 0) {
    return {
      expenseTotalLabel: null,
      unpricedLineNote: "No incurred expenses",
    };
  }
  const total = hasIncurred ? input.incurredExpenseCount! : input.expenseCount;
  const unpriced = hasIncurred
    ? input.unpricedIncurredExpenseCount!
    : input.unpricedExpenseCount;
  return {
    expenseTotalLabel:
      unpriced <= 0
        ? "Expense lines"
        : unpriced === total
          ? null
          : "Priced lines subtotal",
    unpricedLineNote:
      unpriced <= 0
        ? null
        : unpriced === 1
          ? "1 expense line unpriced"
          : `${formatCount(unpriced)} expense lines unpriced`,
  };
}

function buildTotalsSection(
  input: PurchaseReceiptSourceInput,
): PurchaseReceiptOut["totals"] {
  const varianceAmount =
    input.statedTotal !== null && input.expenseTotal !== null
      ? Math.round((input.expenseTotal - input.statedTotal) * 100) / 100
      : null;
  const copy =
    input.reconciliation in RECONCILIATION_COPY
      ? RECONCILIATION_COPY[
          input.reconciliation as keyof typeof RECONCILIATION_COPY
        ]
      : null;
  const varianceLabel =
    copy?.dir && varianceAmount !== null && varianceAmount !== 0
      ? `${formatMoney2(Math.abs(varianceAmount))} ${varianceAmount < 0 ? copy.dir[0] : copy.dir[1]} stated total`
      : null;
  return {
    statedTotal: input.statedTotal,
    formattedStatedTotal:
      input.statedTotal !== null ? formatMoney2(input.statedTotal) : null,
    expenseTotal: input.expenseTotal,
    formattedExpenseTotal:
      input.expenseTotal !== null ? formatMoney2(input.expenseTotal) : null,
    ...resolvePricingSummary(input),
    varianceAmount,
    varianceLabel,
    varianceTone: copy?.tone ?? "neutral",
    reconciliationSummary:
      copy?.summary ??
      (input.statedTotal !== null
        ? "No expenses to compare with the stated total yet."
        : "No stated total yet."),
    reconciliationStatus: input.reconciliation,
  };
}

function buildPaymentSection(
  settlement: FinancialReconciliationSummary | null,
): PurchaseReceiptOut["payment"] {
  if (!settlement) {
    return {
      statusLabel: null,
      tone: "neutral",
      hasNoPaymentFound: false,
      matchedBankPayments: null,
      formattedMatchedBankPayments: null,
    };
  }
  const noPayment = hasNoPaymentFound(settlement);
  const matched =
    !noPayment && settlement.postedTransactionCount > 0
      ? settlement.postedTotal - (settlement.unverifiedPostedTotal ?? 0)
      : null;
  const awaitingBank =
    settlement.outstandingTransactionCount > 0 &&
    (settlement.postedTransactionCount === 0 ||
      settlement.status === "pending");
  const { statusLabel, tone } = noPayment
    ? { statusLabel: NO_PAYMENT_FOUND, tone: "muted" as const }
    : awaitingBank
      ? { statusLabel: "Awaiting bank posting", tone: "muted" as const }
      : SETTLEMENT_STATUS_STYLE[settlement.status];
  return {
    statusLabel,
    tone,
    hasNoPaymentFound: noPayment,
    matchedBankPayments: matched,
    formattedMatchedBankPayments:
      matched !== null ? formatMoney2(matched) : null,
  };
}

function buildShippingSection(
  input: Pick<
    PurchaseReceiptSourceInput,
    "effectiveDeliveryStatus" | "hasShipments"
  >,
): PurchaseReceiptOut["shipping"] {
  const status = input.effectiveDeliveryStatus;
  if (!status) {
    return input.hasShipments
      ? { statusLabel: null, tone: "neutral" }
      : { statusLabel: "No shipment linked", tone: "muted" };
  }
  const option = EFFECTIVE_DELIVERY_STATUS_OPTIONS.find(
    (o) => o.value === status,
  );
  return {
    statusLabel:
      status === "pending" ? "Shipment pending" : (option?.label ?? status),
    tone:
      status === "delivered"
        ? "positive"
        : status === "exception"
          ? "destructive"
          : "neutral",
  };
}

function receiptLineRow(line: PurchaseReceiptLine): ReportRecordRow {
  const meta = [
    line.lineKindLabel && line.isAdjustment ? line.lineKindLabel : null,
    line.quantityLabel,
    line.otherDayLabel,
  ].filter(Boolean);
  return {
    entity: "expense",
    id: line.id,
    title: line.title,
    trailing: line.formattedCost ?? "—",
    badges: [
      ...(line.planned ? [{ label: "Planned", tone: "muted" as const }] : []),
      ...(line.gapSummary
        ? [{ label: "Needs details", tone: "warning" as const }]
        : []),
    ],
    lines: [
      ...(meta.length > 0
        ? [{ text: meta.join(" · "), tone: "muted" as const }]
        : []),
      ...(line.plannedNote
        ? [{ text: line.plannedNote, tone: "muted" as const }]
        : []),
      ...line.categories.map((c) => ({
        text: c.label,
        tone: "muted" as const,
      })),
      ...(line.product
        ? [
            {
              text: line.product.shortenedLabel,
              ref: { entity: "product" as const, id: line.product.id },
            },
          ]
        : []),
      ...(line.gapSummary
        ? [{ text: line.gapSummary, tone: "warning" as const }]
        : []),
    ],
  };
}

function buildReceiptBlocks(
  receipt: Pick<
    PurchaseReceiptOut,
    "items" | "adjustments" | "totals" | "payment" | "shipping"
  >,
): ReportBlock[] {
  const { items, adjustments, totals, payment, shipping } = receipt;
  const figures: ReportFigure[] = [];
  const pushText = (
    id: string,
    label: string,
    text: string | null,
    tone: ReceiptTone,
  ) => {
    if (text)
      figures.push({
        id,
        label,
        value: null,
        format: "text",
        text,
        ...(tone !== "neutral" ? { tone } : {}),
      });
  };
  if (totals.statedTotal !== null)
    figures.push({
      id: "statedTotal",
      label: "Stated total",
      value: totals.statedTotal,
      format: "money",
    });
  if (totals.expenseTotalLabel && totals.expenseTotal !== null) {
    figures.push({
      id: "expenseTotal",
      label: totals.expenseTotalLabel,
      value: totals.expenseTotal,
      format: "money",
    });
  }
  pushText("paymentStatus", "Payment", payment.statusLabel, payment.tone);
  if (payment.matchedBankPayments !== null) {
    figures.push({
      id: "matchedBankPayments",
      label: "Matched bank payments",
      value: payment.matchedBankPayments,
      format: "money",
    });
  }
  pushText("shippingStatus", "Delivery", shipping.statusLabel, shipping.tone);

  const blocks: ReportBlock[] = [];
  if (figures.length > 0)
    blocks.push({ kind: "stats", title: "Receipt summary", figures });
  if (totals.unpricedLineNote)
    blocks.push({ kind: "note", tone: "muted", text: totals.unpricedLineNote });
  if (
    totals.reconciliationStatus === "mismatch" ||
    totals.reconciliationStatus === "refund_adjusted"
  ) {
    blocks.push({
      kind: "note",
      strong: totals.reconciliationStatus === "mismatch",
      tone: totals.reconciliationStatus === "mismatch" ? "warning" : "muted",
      text: totals.varianceLabel
        ? `${totals.reconciliationSummary} (${totals.varianceLabel})`
        : totals.reconciliationSummary,
    });
  }
  blocks.push({
    kind: "records",
    key: "receipt-items",
    title: "Items",
    rows: items.map(receiptLineRow),
    empty: "No item lines recorded on this receipt.",
  });
  if (adjustments.length > 0) {
    blocks.push({
      kind: "records",
      key: "receipt-adjustments",
      title: "Taxes, shipping & adjustments",
      rows: adjustments.map(receiptLineRow),
      empty: "",
    });
  }
  return blocks;
}

/** Pure server presentation builder replacing Swift's `PurchaseReceipt` logic. */
export function buildPurchaseReceiptPresentation(
  input: PurchaseReceiptSourceInput,
): PurchaseReceiptOut {
  const lines = input.expenses.map((e) =>
    buildReceiptLine(e, input.purchaseDate),
  );
  const section = {
    items: lines.filter((l) => !l.isAdjustment),
    adjustments: lines.filter((l) => l.isAdjustment),
    totals: buildTotalsSection(input),
    payment: buildPaymentSection(input.financialReconciliation),
    shipping: buildShippingSection(input),
  };
  return {
    purchaseId: input.purchaseId,
    ...section,
    blocks: buildReceiptBlocks(section),
  };
}

const RECEIPT_PURCHASE_PICK = {
  date: true,
  statedTotal: true,
  expenseTotal: true,
  expenseCount: true,
  unpricedExpenseCount: true,
  incurredExpenseCount: true,
  unpricedIncurredExpenseCount: true,
  reconciliation: true,
  financialReconciliation: true,
  effectiveDeliveryStatus: true,
  dataQuality: true,
} as const;
const receiptPurchaseFields = rawPurchaseOut.pick(RECEIPT_PURCHASE_PICK);
const RECEIPT_PURCHASE_KEYS = Object.keys(RECEIPT_PURCHASE_PICK) as Array<
  keyof typeof RECEIPT_PURCHASE_PICK
>;

function toReceiptExpenseInput(
  rawExpense: unknown,
  purchaseRelatedGaps: readonly DataQualityGap[],
): PurchaseReceiptExpenseInput {
  const e = expenseRawOut.parse(rawExpense);
  const productId = e.productId ?? null;
  return {
    id: e.id,
    name: e.name,
    cost: e.cost ?? null,
    lineKind: e.lineKind ?? null,
    date: e.date ?? null,
    future: Boolean(e.future),
    printedQuantity: e.printedQuantity ?? null,
    productQuantity: e.productQuantity ?? null,
    productQuantityUnit: e.productQuantityUnit ?? null,
    product:
      e.productId && e.productName
        ? { id: e.productId, name: e.productName }
        : null,
    project:
      e.projectId && e.projectName
        ? { id: e.projectId, name: e.projectName }
        : null,
    spendingCategoryName: e.spendingCategoryName ?? null,
    spendingCategorySuggested:
      e.spendingCategoryAllocations?.length === 1 &&
      e.spendingCategoryAllocations[0]?.suggested === true,
    spendingCategoryAllocations: e.spendingCategoryAllocations ?? [],
    expenseGaps: (e.dataQuality?.gaps ?? []).filter(
      (gap) => gap.targetType === "expense",
    ),
    productGaps: productId
      ? [...(e.dataQuality?.relatedGaps ?? []), ...purchaseRelatedGaps].filter(
          (g) => g.targetType === "product" && g.targetId === productId,
        )
      : [],
  };
}

/** Loads a purchase and its expenses from Postgres and returns the receipt presentation. */
export async function readPurchaseReceipt(
  db: Database,
  purchaseCode: PurchaseShortcode,
): Promise<PurchaseReceiptOut> {
  const purchaseUuid = await resolveOrThrow(db, "purchase", purchaseCode);
  const [purchasePage, expensesPage, shipmentRows] = await Promise.all([
    purchaseScaffold.getByIds(db, [purchaseUuid], RECEIPT_PURCHASE_KEYS),
    listAll((pagination) =>
      expenseScaffold.read(db, {
        filters: { purchaseId: purchaseCode },
        sorts: [],
        pagination,
      }),
    ),
    unwrapDb(db)
      .select({ id: shipmentTable.id })
      .from(shipmentTable)
      .where(
        and(
          eq(shipmentTable.purchaseId, purchaseUuid),
          notDeleted(shipmentTable),
        ),
      )
      .limit(1),
  ]);
  const rawPurchase = purchasePage.data[0];
  if (!rawPurchase)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      `Purchase not found: ${purchaseCode}`,
    );
  const purchase = receiptPurchaseFields.parse(rawPurchase);
  const relatedGaps = purchase.dataQuality?.relatedGaps ?? [];
  const expenses = expensesPage.data.map((raw) =>
    toReceiptExpenseInput(raw, relatedGaps),
  );
  return buildPurchaseReceiptPresentation({
    purchaseId: purchaseCode,
    purchaseDate: purchase.date ?? null,
    statedTotal: purchase.statedTotal ?? null,
    expenseTotal: purchase.expenseTotal ?? null,
    expenseCount: purchase.expenseCount ?? expenses.length,
    unpricedExpenseCount: purchase.unpricedExpenseCount ?? 0,
    incurredExpenseCount: purchase.incurredExpenseCount ?? null,
    unpricedIncurredExpenseCount: purchase.unpricedIncurredExpenseCount ?? null,
    reconciliation: purchase.reconciliation ?? "unknown",
    financialReconciliation: purchase.financialReconciliation ?? null,
    effectiveDeliveryStatus: purchase.effectiveDeliveryStatus ?? null,
    hasShipments: shipmentRows.length > 0,
    expenses,
  });
}
