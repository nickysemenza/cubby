import {
  dataCheck,
  dataCheckLabel,
  dataQuality,
  type DataQualityGap,
} from "@cubby/schemas/data-quality";
import {
  financialReconciliationSummary,
  type FinancialReconciliationSummary,
} from "@cubby/schemas/financial-reconciliation";
import { purchaseReconciliation } from "@cubby/schemas/purchase-fields";
import {
  EFFECTIVE_DELIVERY_STATUS_OPTIONS,
  effectiveDeliveryStatus,
} from "@cubby/schemas/shipment-fields";
import {
  spendingCategoryAllocationsSchema,
  SUGGESTED_CATEGORY_LABEL,
} from "@cubby/schemas/spending-classification";
import type { ReactNode } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { readRecordField } from "~/entity/entity-references";
import { formatInstant } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { hasNoPaymentFound, NO_PAYMENT_FOUND } from "~/lib/settlement-summary";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { PageTargetLink } from "./page-target";

const instant = z.union([z.string(), z.date()]).nullish();
const text = z.string().nullish();
const number = z.number().nullish();
const proofLink =
  "relative inline-flex items-center rounded-sm text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2";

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
  const noPayment = payment != null && hasNoPaymentFound(payment);
  const awaitingPosting =
    payment?.status === "pending" &&
    (payment.outstandingTransactionCount > 0 ||
      payment.pendingShipmentAmount !== undefined);
  const settlementLabel = noPayment
    ? NO_PAYMENT_FOUND
    : awaitingPosting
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
  const deliveryVariant: BadgeVariant =
    deliveryOption?.color === "neutral-status"
      ? "secondary"
      : (deliveryOption?.color ?? "secondary");
  const created = readRecordField(record, "createdAt", instant);
  return (
    <div className="purchase-receipt-status">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <PageTargetLink target="financial-settlement" className={proofLink}>
          <Badge
            variant={noPayment ? "secondary" : settlement.variant}
            className="gap-1"
          >
            {settlementLabel}
            <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
          </Badge>
        </PageTargetLink>
        {hasShipments === true ? (
          <PageTargetLink target="shipments" className={proofLink}>
            <Badge variant={deliveryVariant} className="gap-1">
              {deliveryLabel}
              <ChevronRightIcon
                aria-hidden="true"
                className="size-3 shrink-0"
              />
            </Badge>
          </PageTargetLink>
        ) : deliveryOption || hasShipments === false ? (
          <Badge
            variant={deliveryOption ? deliveryVariant : "outline"}
            className={deliveryOption ? undefined : "text-muted-foreground"}
          >
            {deliveryLabel}
          </Badge>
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

/** A line's cost, to the cent like the total beneath it. */
export function ReceiptLineCost({ row }: { row: object }) {
  return <ReceiptAmount value={readRecordField(row, "cost", number)} />;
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
      className="w-fit max-w-full rounded-sm bg-well px-2"
    >
      <ul className="list-disc space-y-0.5 ps-4 pb-2 text-xs text-muted-foreground">
        {gaps.map((gap) => (
          <li key={gap.check}>{gap.message}</li>
        ))}
      </ul>
    </Disclosure>
  );
}

const lineAllocations = (row: object) =>
  readRecordField(
    row,
    "spendingCategoryAllocations",
    spendingCategoryAllocationsSchema.nullish(),
  ) ?? [];

/** A line's category amounts, when its category alone would leave them out. */
export function purchaseLineShares(row: object) {
  const shares = lineAllocations(row);
  return shares.length > 1 ||
    shares.some((share) => share.incomplete && share.spendingCategoryId)
    ? shares
    : [];
}

/** A line whose whole cost has no category. */
export function isUncategorizedLine(row: object) {
  const [share, ...others] = lineAllocations(row);
  return (
    share !== undefined &&
    share.spendingCategoryId === null &&
    others.length === 0
  );
}

/** What a receipt line says beneath itself; null when its cells say it all. */
export function purchaseLineDetail(row: object, record: object): ReactNode {
  const shares = purchaseLineShares(row);
  const planned =
    readRecordField(row, "future", z.boolean().nullish()) === true;
  const productId = readRecordField(row, "productId", text);
  const gaps = productId
    ? (
        readRecordField(record, "dataQuality", dataQuality.nullish())
          ?.relatedGaps ?? []
      ).filter(
        (gap) => gap.targetType === "product" && gap.targetId === productId,
      )
    : [];
  if (shares.length === 0 && !planned && gaps.length === 0) return null;
  return (
    <RecordPillHost host="default" wrap="words">
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {planned ? (
          <span className="inline-flex flex-wrap items-center gap-2 text-muted-foreground">
            <Badge variant="secondary">Planned</Badge>
            Excluded from expense total
          </span>
        ) : null}
        {shares.map((share) => (
          <span
            key={`${share.spendingCategoryId ?? "unclassified"}:${share.basis}`}
            className="inline-flex min-w-0 flex-wrap items-center gap-1"
          >
            {share.spendingCategoryId ? (
              <EntityRefLink
                entity="spendingCategory"
                id={share.spendingCategoryId}
                name={share.spendingCategoryName ?? "Spending category"}
              />
            ) : (
              <span className="text-muted-foreground">Uncategorized</span>
            )}
            <ReceiptAmount
              value={share.amount}
              unknownLabel="Allocation amount unknown"
            />
            {share.incomplete ? (
              <Badge variant="secondary">Incomplete allocation</Badge>
            ) : null}
            {share.suggested ? (
              <Badge variant="outline" className="border-proposal-border">
                {SUGGESTED_CATEGORY_LABEL}
              </Badge>
            ) : null}
          </span>
        ))}
        {gaps.length > 0 ? <ProductGaps gaps={gaps} /> : null}
      </div>
    </RecordPillHost>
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

/**
 * The purchase's own totals. They cover every line, loaded or not, and leave
 * planned lines out, so a table must never sum its rows in their place.
 */
export function purchaseReceiptTotals(record: object): {
  id: string;
  label: string;
  value: ReactNode;
}[] {
  const total = readRecordField(record, "expenseTotal", number);
  const pricing = purchaseExpensePricing(record);
  const note = purchaseExpensePricingNote(pricing);
  if (total == null && note === null) return [];
  const stated =
    readRecordField(
      record,
      "reconciliation",
      purchaseReconciliation.nullish(),
    ) === "mismatch"
      ? readRecordField(record, "statedTotal", number)
      : null;
  return [
    {
      id: "expense-total",
      label:
        note ??
        (pricing === "partial" ? "Priced expense subtotal" : "Expense total"),
      value: <ReceiptAmount value={note === null ? total : null} />,
    },
    ...(stated == null
      ? []
      : [
          {
            id: "stated-total",
            label: "Stated total",
            value: <ReceiptAmount value={stated} />,
          },
        ]),
  ];
}

/** The totals under a phone's rows, where there is no table footer. */
export function PurchaseReceiptTotals({ record }: { record: object }) {
  const totals = purchaseReceiptTotals(record);
  return totals.length === 0 ? null : (
    <dl className="purchase-receipt-total">
      {totals.map(({ id, label, value }) => (
        <div key={id}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
