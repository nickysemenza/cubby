import {
  dataCheck,
  dataCheckLabel,
  dataQuality,
  type DataQualityGap,
} from "@cubby/schemas/data-quality";
import {
  expenseLineKindSchema,
  isPurchaseAdjustmentExpense,
} from "@cubby/schemas/expense-line-kind";
import {
  financialReconciliationSummary,
  type FinancialReconciliationSummary,
} from "@cubby/schemas/financial-reconciliation";
import {
  EFFECTIVE_DELIVERY_STATUS_OPTIONS,
  effectiveDeliveryStatus,
} from "@cubby/schemas/shipment-fields";
import {
  spendingCategoryAllocationsSchema,
  SUGGESTED_CATEGORY_LABEL,
} from "@cubby/schemas/spending-classification";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { readRecordField } from "~/entity/entity-references";
import type { BaseListRow } from "~/entity/hooks/use-entity-list";
import type { InfiniteScrollControls } from "~/entity/hooks/use-infinite-table-list";
import { formatInstant } from "~/lib/date-format";
import { formatCurrency, formatUnits } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { PageTargetLink } from "./page-target";

const instant = z.union([z.string(), z.date()]).nullish();
const text = z.string().nullish();
const number = z.number().nullish();
const proofLink =
  "inline-flex min-h-11 items-center rounded-sm text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring md:min-h-7";

const paymentLabels = {
  unknown: { label: "Payment status unknown", variant: "secondary" },
  pending: { label: "Pending bank match", variant: "secondary" },
  partly_settled: { label: "Partly settled", variant: "info" },
  match: { label: "Payment settled", variant: "positive" },
  mismatch: { label: "Payment mismatch", variant: "destructive" },
} satisfies Record<
  FinancialReconciliationSummary["status"],
  { label: string; variant: BadgeVariant }
>;

export function PurchaseReceiptStatus({
  record,
  hasShipments,
}: {
  record: object;
  hasShipments: boolean | undefined;
}) {
  const payment = readRecordField(
    record,
    "financialReconciliation",
    financialReconciliationSummary.nullish(),
  );
  const settlement = paymentLabels[payment?.status ?? "unknown"];
  const settlementLabel =
    payment?.status === "pending" && payment.outstandingTransactionCount > 0
      ? "Awaiting bank posting"
      : settlement.label;
  const delivery = readRecordField(
    record,
    "effectiveDeliveryStatus",
    effectiveDeliveryStatus.nullish(),
  );
  const deliveryOption = EFFECTIVE_DELIVERY_STATUS_OPTIONS.find(
    ({ value }) => value === delivery,
  );
  const deliveryLabel = deliveryOption
    ? `Delivery · ${deliveryOption.label}`
    : hasShipments === false
      ? "No shipment linked"
      : "Linked shipments";
  const deliveryBadge = (
    <Badge
      variant={
        deliveryOption?.color === "neutral-status"
          ? "secondary"
          : (deliveryOption?.color ?? "secondary")
      }
    >
      {deliveryLabel}
    </Badge>
  );
  const created = readRecordField(record, "createdAt", instant);
  return (
    <div className="purchase-receipt-status">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3">
        <PageTargetLink target="financial-settlement" className={proofLink}>
          <Badge variant={settlement.variant}>{settlementLabel}</Badge>
        </PageTargetLink>
        {hasShipments === true ? (
          <PageTargetLink target="shipments" className={proofLink}>
            {deliveryBadge}
          </PageTargetLink>
        ) : deliveryOption || hasShipments === false ? (
          deliveryBadge
        ) : null}
      </div>
      <PageTargetLink target="provenance" className={proofLink}>
        {created
          ? `Proof · Recorded ${formatInstant(created, "monthDayTime")}`
          : "Proof and timing"}
      </PageTargetLink>
    </div>
  );
}

function ReceiptAmount({
  value,
  unknownLabel = "Price unknown",
}: {
  value: number | null | undefined;
  unknownLabel?: string;
}) {
  return value == null ? (
    <span className="text-muted-foreground" aria-label={unknownLabel}>
      —
    </span>
  ) : (
    <span className="font-mono tabular-nums">
      {formatCurrency(value, 2, { fixedCents: true })}
    </span>
  );
}

function ProductGaps({ gaps }: { gaps: readonly DataQualityGap[] }) {
  const labels = new Set(
    gaps.map(({ check }) => {
      if (check === "product_image" || check === "product_display_image")
        return "image";
      const parsed = dataCheck.safeParse(check);
      return parsed.success
        ? dataCheckLabel[parsed.data].toLowerCase()
        : "other details";
    }),
  );
  const prefix = gaps.every(({ kind }) => kind === "missing")
    ? "Missing"
    : "Product checks";
  return (
    <Disclosure
      summary={
        <span className="text-xs">
          {prefix} · {[...labels].join(", ")}
        </span>
      }
      className="col-span-2 w-fit max-w-full rounded-sm bg-well px-2"
    >
      <ul className="list-disc space-y-0.5 ps-4 pb-2 text-xs text-muted-foreground">
        {gaps.map((gap) => (
          <li key={gap.check}>{gap.message}</li>
        ))}
      </ul>
    </Disclosure>
  );
}

function ReceiptLine({
  row,
  gaps,
}: {
  row: BaseListRow;
  gaps: readonly DataQualityGap[];
}) {
  const productId = readRecordField(row, "productId", text);
  const productName = readRecordField(row, "productName", text);
  const categories = readRecordField(
    row,
    "spendingCategoryAllocations",
    spendingCategoryAllocationsSchema.nullish(),
  );
  const categoryId = readRecordField(row, "spendingCategoryId", text);
  const categoryName = readRecordField(row, "spendingCategoryName", text);
  const productQuantity = readRecordField(row, "productQuantity", number);
  const quantity =
    productQuantity ?? readRecordField(row, "printedQuantity", number);
  const unit =
    productQuantity == null
      ? null
      : readRecordField(row, "productQuantityUnit", text);
  const cost = readRecordField(row, "cost", number);
  const planned =
    readRecordField(row, "future", z.boolean().nullish()) === true;
  const productGaps = productId
    ? gaps.filter(
        (gap) => gap.targetType === "product" && gap.targetId === productId,
      )
    : [];
  return (
    <li className="purchase-receipt-line" data-row-cursor-target>
      <div className="flex min-w-0 items-baseline gap-2">
        {quantity == null ? null : (
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            {formatUnits(quantity)}
            {unit ? ` ${unit}` : "×"}
          </span>
        )}
        <EntityRefLink
          entity="expense"
          id={row.id}
          name={row.name ?? "Expense"}
        />
      </div>
      <div className="justify-self-end">
        <ReceiptAmount value={cost} />
      </div>
      <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
        {productId ? (
          <EntityRefLink
            entity="product"
            id={productId}
            name={productName ?? "Linked product"}
            shortLabel={
              productName && productName === row.name ? "Product" : undefined
            }
          />
        ) : null}
        {categories?.length ? (
          categories.map((category) => (
            <span
              key={`${category.spendingCategoryId ?? "unclassified"}:${category.basis}`}
              className="inline-flex min-w-0 items-center gap-1"
            >
              {category.spendingCategoryId ? (
                <EntityRefLink
                  entity="spendingCategory"
                  id={category.spendingCategoryId}
                  name={category.spendingCategoryName ?? "Spending category"}
                />
              ) : (
                <span className="text-muted-foreground">Uncategorized</span>
              )}
              {categories.length > 1 || category.incomplete ? (
                <ReceiptAmount
                  value={category.amount}
                  unknownLabel="Allocation amount unknown"
                />
              ) : null}
              {category.incomplete ? (
                <Badge variant="secondary">Incomplete allocation</Badge>
              ) : null}
              {category.suggested ? (
                <Badge variant="outline" className="border-proposal-border">
                  {SUGGESTED_CATEGORY_LABEL}
                </Badge>
              ) : null}
            </span>
          ))
        ) : categoryId ? (
          <EntityRefLink
            entity="spendingCategory"
            id={categoryId}
            name={categoryName ?? "Spending category"}
          />
        ) : null}
      </div>
      {planned ? (
        <div className="col-span-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="secondary">Planned</Badge>
          <span>Excluded from expense total</span>
        </div>
      ) : null}
      {productGaps.length > 0 ? <ProductGaps gaps={productGaps} /> : null}
    </li>
  );
}

export function purchaseExpensePricing(record: object) {
  const incurred = readRecordField(record, "incurredExpenseCount", number);
  const unpricedIncurred = readRecordField(
    record,
    "unpricedIncurredExpenseCount",
    number,
  );
  const hasIncurredCounts = incurred != null && unpricedIncurred != null;
  if (hasIncurredCounts && incurred === 0) return "no-incurred";
  const unpriced = hasIncurredCounts
    ? unpricedIncurred
    : (readRecordField(record, "unpricedExpenseCount", number) ?? 0);
  if (unpriced === 0) return "priced";
  const count = hasIncurredCounts
    ? incurred
    : readRecordField(record, "expenseCount", number);
  return unpriced === count ? "unpriced" : "partial";
}

export function purchaseExpensePricingNote(
  pricing: ReturnType<typeof purchaseExpensePricing>,
) {
  if (pricing === "unpriced") return "All incurred expenses unpriced";
  if (pricing === "no-incurred") return "No incurred expenses";
  return null;
}

export function PurchaseReceiptLines({
  rows,
  record,
  onShowTable,
  paging,
}: {
  rows: readonly BaseListRow[];
  record: object;
  onShowTable: () => void;
  paging: InfiniteScrollControls;
}) {
  const quality = readRecordField(record, "dataQuality", dataQuality.nullish());
  const total = readRecordField(record, "expenseTotal", number);
  const pricing = purchaseExpensePricing(record);
  const pricingNote = purchaseExpensePricingNote(pricing);
  const ordered = rows.map((row) => ({
    row,
    kind: readRecordField(row, "lineKind", expenseLineKindSchema.nullish()),
  }));
  const isItem = ({ kind }: (typeof ordered)[number]) =>
    kind == null || !isPurchaseAdjustmentExpense({ lineKind: kind });
  return (
    <>
      <RecordPillHost host="default" wrap="words">
        <ul aria-label="Receipt lines" className="purchase-receipt-lines">
          {[
            ...ordered.filter(isItem),
            ...ordered.filter((line) => !isItem(line)),
          ].map(({ row }) => (
            <ReceiptLine
              key={row.id}
              row={row}
              gaps={quality?.relatedGaps ?? []}
            />
          ))}
        </ul>
      </RecordPillHost>
      {total == null && pricingNote == null ? null : (
        <div className="purchase-receipt-total">
          <span>
            {pricing === "partial"
              ? "Priced expense subtotal"
              : "Expense total"}
          </span>
          {pricingNote ? (
            <span className="text-muted-foreground">{pricingNote}</span>
          ) : (
            <ReceiptAmount value={total} />
          )}
        </div>
      )}
      {paging.isFetchNextPageError || paging.hasNextPage ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ms-2 text-link"
          disabled={paging.isFetchingNextPage}
          onClick={
            paging.isFetchNextPageError
              ? paging.retryNextPage
              : paging.fetchNextPage
          }
        >
          {paging.isFetchingNextPage
            ? "Loading receipt lines…"
            : paging.isFetchNextPageError
              ? "Retry loading receipt lines"
              : "Load more receipt lines"}
        </Button>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ms-2 text-link"
        onClick={onShowTable}
      >
        Show as table
      </Button>
    </>
  );
}
