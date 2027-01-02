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
import { eq, and } from "drizzle-orm";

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

const GAP_MISSING_FACTS: Record<string, string> = {
  product_brand: "brand",
  product_external_id: "identifier",
  product_image: "photo",
  product_display_image: "photo",
  product_category: "product category",
  expense_cost: "price",
  expense_quantity: "quantity",
};

const LIST_FORMAT = new Intl.ListFormat("en", {
  style: "long",
  type: "conjunction",
});

type ReceiptTone = PurchaseReceiptOut["payment"]["tone"];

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
  singleShopOrderDeliveryStatus: EffectiveDeliveryStatus | null;
  expenses: readonly PurchaseReceiptExpenseInput[];
}

function distinctStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function mapReceiptGaps(gaps: readonly DataQualityGap[]) {
  return gaps
    .filter((gap) => gap.message.trim().length > 0)
    .map((gap) => ({
      check: gap.check,
      message: gap.message,
      missingFact: GAP_MISSING_FACTS[gap.check] ?? null,
    }));
}

export function formatReceiptGapSummary(
  gaps: ReadonlyArray<{ missingFact: string | null; message: string }>,
): string | null {
  if (gaps.length === 0) return null;
  const facts = distinctStrings(
    gaps
      .map((gap) => gap.missingFact)
      .filter((fact): fact is string => fact !== null),
  );
  const other = distinctStrings(
    gaps.filter((gap) => gap.missingFact === null).map((gap) => gap.message),
  ).length;
  if (facts.length === 0) {
    return other === 1 ? "1 record gap" : `${formatCount(other)} record gaps`;
  }
  const missing = `Missing ${LIST_FORMAT.format(facts)}`;
  return other === 0 ? missing : `${missing} · +${formatCount(other)}`;
}

function formatLineQuantity(
  expense: Pick<
    PurchaseReceiptExpenseInput,
    "productQuantity" | "productQuantityUnit" | "printedQuantity"
  >,
): string | null {
  if (expense.productQuantity !== null) {
    const qty = formatCount(expense.productQuantity);
    return expense.productQuantityUnit
      ? `${qty} ${expense.productQuantityUnit}`
      : qty;
  }
  if (expense.printedQuantity !== null) {
    return formatCount(expense.printedQuantity);
  }
  return null;
}

function formatCategoryLabel(params: {
  name: string;
  amount: number | null;
  suggested: boolean;
  incomplete: boolean;
  showAmount: boolean;
}): string {
  const parts = [params.name];
  if (params.showAmount) {
    if (params.amount !== null) {
      parts.push(
        formatCurrency(params.amount, 2, { fixedCents: true }).replace(
          "−$",
          "−\u2060$",
        ),
      );
    } else if (params.incomplete) {
      parts.push("Unpriced share");
    }
  }
  if (params.suggested) parts.push("Suggested");
  if (params.incomplete) parts.push("Allocation incomplete");
  return parts.join(" · ");
}

function buildReceiptCategories(
  expense: PurchaseReceiptExpenseInput,
): PurchaseReceiptLine["categories"] {
  if (expense.spendingCategoryAllocations.length > 0) {
    const count = expense.spendingCategoryAllocations.length;
    return expense.spendingCategoryAllocations.map((allocation) => {
      const name = allocation.spendingCategoryName ?? "Uncategorized";
      const suggested = allocation.suggested === true;
      const showAmount =
        count > 1 ||
        allocation.incomplete ||
        (allocation.amount !== null && allocation.amount !== expense.cost);
      return {
        name,
        suggested,
        amount: allocation.amount,
        incomplete: allocation.incomplete,
        label: formatCategoryLabel({
          name,
          amount: allocation.amount,
          suggested,
          incomplete: allocation.incomplete,
          showAmount,
        }),
      };
    });
  }
  if (!expense.spendingCategoryName) return [];
  return [
    {
      name: expense.spendingCategoryName,
      suggested: expense.spendingCategorySuggested,
      amount: null,
      incomplete: false,
      label: formatCategoryLabel({
        name: expense.spendingCategoryName,
        amount: null,
        suggested: expense.spendingCategorySuggested,
        incomplete: false,
        showAmount: false,
      }),
    },
  ];
}

function buildReceiptLine(
  expense: PurchaseReceiptExpenseInput,
  purchaseDate: string | null,
): PurchaseReceiptLine {
  const adjustment = isPurchaseAdjustmentExpense({
    lineKind: expense.lineKind as Parameters<
      typeof isPurchaseAdjustmentExpense
    >[0]["lineKind"],
  });
  const lineKindLabel =
    expense.lineKind && expense.lineKind in EXPENSE_LINE_KIND_LABELS
      ? EXPENSE_LINE_KIND_LABELS[
          expense.lineKind as keyof typeof EXPENSE_LINE_KIND_LABELS
        ]
      : null;
  const expenseGaps = mapReceiptGaps(expense.expenseGaps);
  const productGaps = mapReceiptGaps(expense.productGaps);
  const otherDayLabel =
    expense.date && expense.date !== purchaseDate
      ? formatCalendarDay(expense.date, "dateShort")
      : null;
  const product = expense.product
    ? {
        id: parseShortcodeFor("product", expense.product.id),
        title: expense.product.name,
        shortenedLabel:
          expense.product.name.toLowerCase() === expense.name.toLowerCase()
            ? "Product"
            : expense.product.name,
      }
    : null;
  return {
    id: parseShortcodeFor("expense", expense.id),
    title: expense.name,
    isAdjustment: adjustment,
    lineKind: expense.lineKind,
    lineKindLabel,
    cost: expense.cost,
    formattedCost:
      expense.cost !== null
        ? formatCurrency(expense.cost, 2, { fixedCents: true })
        : null,
    quantityLabel: formatLineQuantity(expense),
    date: expense.date,
    otherDayLabel,
    planned: expense.future,
    plannedNote: expense.future
      ? "Planned · Excluded from expense total"
      : null,
    product,
    project: expense.project
      ? { id: expense.project.id, title: expense.project.name }
      : null,
    categories: buildReceiptCategories(expense),
    expenseGaps,
    productGaps,
    gapSummary: formatReceiptGapSummary([...expenseGaps, ...productGaps]),
  };
}

function resolveUnpricedLineNote(
  input: PurchaseReceiptSourceInput,
): string | null {
  const hasIncurred =
    input.incurredExpenseCount !== null &&
    input.unpricedIncurredExpenseCount !== null;
  if (hasIncurred && input.incurredExpenseCount === 0) {
    return "No incurred expenses";
  }
  const unpriced = hasIncurred
    ? input.unpricedIncurredExpenseCount!
    : input.unpricedExpenseCount;
  if (unpriced <= 0) return null;
  return unpriced === 1
    ? "1 expense line unpriced"
    : `${formatCount(unpriced)} expense lines unpriced`;
}

function resolveExpenseTotalLabel(
  input: PurchaseReceiptSourceInput,
): string | null {
  const hasIncurred =
    input.incurredExpenseCount !== null &&
    input.unpricedIncurredExpenseCount !== null;
  if (hasIncurred) {
    if (
      input.incurredExpenseCount === 0 ||
      input.unpricedIncurredExpenseCount === input.incurredExpenseCount
    ) {
      return null;
    }
    return input.unpricedIncurredExpenseCount! > 0
      ? "Priced lines subtotal"
      : "Expense lines";
  }
  if (input.unpricedExpenseCount <= 0) return "Expense lines";
  return input.expenseCount === input.unpricedExpenseCount
    ? null
    : "Priced lines subtotal";
}

function resolveReconciliationVariance(
  reconciliation: PurchaseReconciliation,
  statedTotal: number | null,
  varianceAmount: number | null,
): {
  varianceLabel: string | null;
  varianceTone: ReceiptTone;
  reconciliationSummary: string;
} {
  if (reconciliation === "match") {
    return {
      varianceLabel: null,
      varianceTone: "positive",
      reconciliationSummary: "The expenses add up to the stated total.",
    };
  }
  const hasNonZeroVariance = varianceAmount !== null && varianceAmount !== 0;
  const formattedAbs = hasNonZeroVariance
    ? formatCurrency(Math.abs(varianceAmount), 2, { fixedCents: true })
    : null;
  if (reconciliation === "refund_adjusted") {
    return {
      varianceLabel: formattedAbs
        ? `${formattedAbs} ${varianceAmount! < 0 ? "under" : "over"} stated total`
        : null,
      varianceTone: "muted",
      reconciliationSummary:
        "Refunds explain the difference from the stated total.",
    };
  }
  if (reconciliation === "mismatch") {
    return {
      varianceLabel: formattedAbs
        ? `${formattedAbs} ${varianceAmount! < 0 ? "short of" : "over"} stated total`
        : null,
      varianceTone: "warning",
      reconciliationSummary:
        "The expenses don't match the stated total. Check the expenses, stated total, and any refunds.",
    };
  }
  return {
    varianceLabel: null,
    varianceTone: "neutral",
    reconciliationSummary:
      statedTotal !== null
        ? "No expenses to compare with the stated total yet."
        : "No stated total yet.",
  };
}

function buildTotalsSection(
  input: PurchaseReceiptSourceInput,
): PurchaseReceiptOut["totals"] {
  const varianceAmount =
    input.statedTotal !== null && input.expenseTotal !== null
      ? Math.round((input.expenseTotal - input.statedTotal) * 100) / 100
      : null;
  const variance = resolveReconciliationVariance(
    input.reconciliation,
    input.statedTotal,
    varianceAmount,
  );
  return {
    statedTotal: input.statedTotal,
    formattedStatedTotal:
      input.statedTotal !== null
        ? formatCurrency(input.statedTotal, 2, { fixedCents: true })
        : null,
    expenseTotal: input.expenseTotal,
    formattedExpenseTotal:
      input.expenseTotal !== null
        ? formatCurrency(input.expenseTotal, 2, { fixedCents: true })
        : null,
    expenseTotalLabel: resolveExpenseTotalLabel(input),
    unpricedLineNote: resolveUnpricedLineNote(input),
    varianceAmount,
    ...variance,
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

  let statusLabel: string | null = null;
  let tone: ReceiptTone = "neutral";
  if (noPayment) {
    statusLabel = NO_PAYMENT_FOUND;
    tone = "muted";
  } else if (
    settlement.outstandingTransactionCount > 0 &&
    settlement.postedTransactionCount === 0
  ) {
    statusLabel = "Awaiting bank posting";
    tone = "muted";
  } else {
    switch (settlement.status) {
      case "pending":
        statusLabel =
          settlement.outstandingTransactionCount > 0
            ? "Awaiting bank posting"
            : "Payment unconfirmed";
        tone = "muted";
        break;
      case "partly_settled":
        statusLabel = "Partly settled";
        tone = "warning";
        break;
      case "match":
        statusLabel = "Settled";
        tone = "positive";
        break;
      case "mismatch":
        statusLabel = "Payment mismatch";
        tone = "destructive";
        break;
      case "unknown":
        statusLabel = "Payment unconfirmed";
        tone = "muted";
        break;
    }
  }
  return {
    statusLabel,
    tone,
    hasNoPaymentFound: noPayment,
    matchedBankPayments: matched,
    formattedMatchedBankPayments:
      matched !== null
        ? formatCurrency(matched, 2, { fixedCents: true })
        : null,
  };
}

function deliveryOptionFor(status: EffectiveDeliveryStatus) {
  return EFFECTIVE_DELIVERY_STATUS_OPTIONS.find(
    (option) => option.value === status,
  );
}

function buildShippingSection(
  input: PurchaseReceiptSourceInput,
): PurchaseReceiptOut["shipping"] {
  if (input.effectiveDeliveryStatus) {
    const option = deliveryOptionFor(input.effectiveDeliveryStatus);
    const label =
      input.effectiveDeliveryStatus === "pending"
        ? "Shipment pending"
        : (option?.label ?? input.effectiveDeliveryStatus);
    const tone: ReceiptTone =
      input.effectiveDeliveryStatus === "delivered"
        ? "positive"
        : input.effectiveDeliveryStatus === "exception"
          ? "destructive"
          : "neutral";
    return { statusLabel: label, tone };
  }
  if (!input.hasShipments) {
    if (input.singleShopOrderDeliveryStatus) {
      const option = deliveryOptionFor(input.singleShopOrderDeliveryStatus);
      return {
        statusLabel: option?.label ?? input.singleShopOrderDeliveryStatus,
        tone:
          input.singleShopOrderDeliveryStatus === "delivered"
            ? "positive"
            : "neutral",
      };
    }
    return { statusLabel: "No shipment linked", tone: "muted" };
  }
  return { statusLabel: null, tone: "neutral" };
}

function receiptLineRow(line: PurchaseReceiptLine): ReportRecordRow {
  const detailLines: NonNullable<ReportRecordRow["lines"]> = [];
  const metaParts = [
    line.lineKindLabel && line.isAdjustment ? line.lineKindLabel : null,
    line.quantityLabel,
    line.otherDayLabel,
  ].filter(Boolean);
  if (metaParts.length > 0) {
    detailLines.push({ text: metaParts.join(" · "), tone: "muted" });
  }
  if (line.plannedNote) {
    detailLines.push({ text: line.plannedNote, tone: "muted" });
  }
  for (const category of line.categories) {
    detailLines.push({ text: category.label, tone: "muted" });
  }
  if (line.product) {
    detailLines.push({
      text: line.product.shortenedLabel,
      ref: { entity: "product", id: line.product.id },
    });
  }
  if (line.gapSummary) {
    detailLines.push({ text: line.gapSummary, tone: "warning" });
  }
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
    lines: detailLines,
  };
}

function buildReceiptBlocks(
  items: readonly PurchaseReceiptLine[],
  adjustments: readonly PurchaseReceiptLine[],
  totals: PurchaseReceiptOut["totals"],
  payment: PurchaseReceiptOut["payment"],
  shipping: PurchaseReceiptOut["shipping"],
): ReportBlock[] {
  const figures: Extract<ReportBlock, { kind: "stats" }>["figures"] = [];
  if (totals.statedTotal !== null) {
    figures.push({
      id: "statedTotal",
      label: "Stated total",
      value: totals.statedTotal,
      format: "money",
    });
  }
  if (totals.expenseTotalLabel && totals.expenseTotal !== null) {
    figures.push({
      id: "expenseTotal",
      label: totals.expenseTotalLabel,
      value: totals.expenseTotal,
      format: "money",
    });
  }
  if (payment.statusLabel) {
    figures.push({
      id: "paymentStatus",
      label: "Payment",
      value: null,
      format: "text",
      text: payment.statusLabel,
      ...(payment.tone !== "neutral" ? { tone: payment.tone } : {}),
    });
  }
  if (payment.matchedBankPayments !== null) {
    figures.push({
      id: "matchedBankPayments",
      label: "Matched bank payments",
      value: payment.matchedBankPayments,
      format: "money",
    });
  }
  if (shipping.statusLabel) {
    figures.push({
      id: "shippingStatus",
      label: "Delivery",
      value: null,
      format: "text",
      text: shipping.statusLabel,
      ...(shipping.tone !== "neutral" ? { tone: shipping.tone } : {}),
    });
  }

  const blocks: ReportBlock[] = [];
  if (figures.length > 0) {
    blocks.push({ kind: "stats", title: "Receipt summary", figures });
  }
  if (totals.unpricedLineNote) {
    blocks.push({ kind: "note", tone: "muted", text: totals.unpricedLineNote });
  }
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
  const lines = input.expenses.map((expense) =>
    buildReceiptLine(expense, input.purchaseDate),
  );
  const items = lines.filter((line) => !line.isAdjustment);
  const adjustments = lines.filter((line) => line.isAdjustment);
  const totals = buildTotalsSection(input);
  const payment = buildPaymentSection(input.financialReconciliation);
  const shipping = buildShippingSection(input);
  return {
    purchaseId: input.purchaseId,
    items,
    adjustments,
    totals,
    payment,
    shipping,
    blocks: buildReceiptBlocks(items, adjustments, totals, payment, shipping),
  };
}

const receiptPurchaseFields = rawPurchaseOut.pick({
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
});

/** Loads a purchase and its expenses from Postgres and returns the receipt presentation. */
export async function readPurchaseReceipt(
  db: Database,
  purchaseCode: PurchaseShortcode,
): Promise<PurchaseReceiptOut> {
  const purchaseUuid = await resolveOrThrow(db, "purchase", purchaseCode);
  const [purchasePage, expensesPage, shipmentRows] = await Promise.all([
    purchaseScaffold.getByIds(
      db,
      [purchaseUuid],
      [
        "date",
        "statedTotal",
        "expenseTotal",
        "expenseCount",
        "unpricedExpenseCount",
        "incurredExpenseCount",
        "unpricedIncurredExpenseCount",
        "reconciliation",
        "financialReconciliation",
        "effectiveDeliveryStatus",
        "dataQuality",
      ],
    ),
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
  if (!rawPurchase) {
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      `Purchase not found: ${purchaseCode}`,
    );
  }
  const purchase = receiptPurchaseFields.parse(rawPurchase);
  const purchaseRelatedGaps = purchase.dataQuality?.relatedGaps ?? [];
  const expenses: PurchaseReceiptExpenseInput[] = expensesPage.data.map(
    (rawExpense) => {
      const expense = expenseRawOut.parse(rawExpense);
      const productId = expense.productId ?? null;
      const expenseOwnGaps = (expense.dataQuality?.gaps ?? []).filter(
        (gap) => gap.targetType === "expense",
      );
      const productGaps = productId
        ? [
            ...(expense.dataQuality?.relatedGaps ?? []),
            ...purchaseRelatedGaps,
          ].filter(
            (gap) => gap.targetType === "product" && gap.targetId === productId,
          )
        : [];
      return {
        id: expense.id,
        name: expense.name,
        cost: expense.cost ?? null,
        lineKind: expense.lineKind ?? null,
        date: expense.date ?? null,
        future: Boolean(expense.future),
        printedQuantity: expense.printedQuantity ?? null,
        productQuantity: expense.productQuantity ?? null,
        productQuantityUnit: expense.productQuantityUnit ?? null,
        product:
          expense.productId && expense.productName
            ? { id: expense.productId, name: expense.productName }
            : null,
        project:
          expense.projectId && expense.projectName
            ? { id: expense.projectId, name: expense.projectName }
            : null,
        spendingCategoryName: expense.spendingCategoryName ?? null,
        spendingCategorySuggested:
          expense.spendingCategoryAllocations?.length === 1 &&
          expense.spendingCategoryAllocations[0]?.suggested === true,
        spendingCategoryAllocations: expense.spendingCategoryAllocations ?? [],
        expenseGaps: expenseOwnGaps,
        productGaps,
      };
    },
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
    singleShopOrderDeliveryStatus: null,
    expenses,
  });
}
