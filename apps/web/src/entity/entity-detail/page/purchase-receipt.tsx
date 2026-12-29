import { dataQuality, type DataQualityGap } from "@cubby/schemas/data-quality";
import {
  expenseLineKindSchema,
  isPurchaseAdjustmentExpense,
} from "@cubby/schemas/expense-line-kind";
import { financialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import {
  spendingCategoryAllocationsSchema,
  SUGGESTED_CATEGORY_LABEL,
} from "@cubby/schemas/spending-classification";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { readRecordField } from "~/entity/entity-references";
import type { BaseListRow } from "~/entity/hooks/use-entity-list";
import { formatInstant } from "~/lib/date-format";
import { formatCurrency, formatUnits } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import { PageTargetLink } from "./page-target";

const instant = z.union([z.string(), z.date()]).nullish();
const text = z.string().nullish();
const number = z.number().nullish();
const proofLink =
  "inline-flex min-h-11 items-center rounded-sm text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring md:min-h-7";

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
  const created = readRecordField(record, "createdAt", instant);
  return (
    <div className="purchase-receipt-status">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3">
        {payment?.status === "pending" ? (
          <PageTargetLink target="financial-settlement" className={proofLink}>
            <Badge variant="secondary">Pending bank match</Badge>
          </PageTargetLink>
        ) : null}
        {hasShipments === true ? (
          <PageTargetLink target="shipments" className={proofLink}>
            <Badge variant="secondary">Linked shipments</Badge>
          </PageTargetLink>
        ) : hasShipments === false ? (
          <Badge variant="secondary">No shipment linked</Badge>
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

function ReceiptAmount({ value }: { value: number | null | undefined }) {
  return value == null ? (
    <span className="text-muted-foreground" aria-label="Price unknown">
      —
    </span>
  ) : (
    <span className="font-mono tabular-nums">
      {formatCurrency(value, 2, { fixedCents: true })}
    </span>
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
  const quantity =
    readRecordField(row, "printedQuantity", number) ??
    readRecordField(row, "productQuantity", number);
  const unit = readRecordField(row, "productQuantityUnit", text);
  const cost = readRecordField(row, "cost", number);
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
          />
        ) : null}
        {categories?.length ? (
          categories.map((category) => (
            <span
              key={category.spendingCategoryId ?? "unclassified"}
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
      {productId && productGaps.length > 0 ? (
        <div className="col-span-2 w-fit max-w-full rounded-sm bg-well px-2 py-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Linked product</span>
          <ul className="mt-1 list-disc space-y-0.5 ps-4">
            {productGaps.map((gap) => (
              <li key={gap.check}>{gap.message}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </li>
  );
}

export function PurchaseReceiptLines({
  rows,
  record,
  onShowTable,
}: {
  rows: readonly BaseListRow[];
  record: object;
  onShowTable: () => void;
}) {
  const quality = readRecordField(record, "dataQuality", dataQuality.nullish());
  const total = readRecordField(record, "expenseTotal", number);
  const ordered = rows.map((row) => ({
    row,
    kind: readRecordField(row, "lineKind", expenseLineKindSchema.nullish()),
  }));
  const isItem = ({ kind }: (typeof ordered)[number]) =>
    kind == null || !isPurchaseAdjustmentExpense({ lineKind: kind });
  return (
    <>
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
      {total == null ? null : (
        <div className="purchase-receipt-total">
          <span>Expense total</span>
          <ReceiptAmount value={total} />
        </div>
      )}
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
