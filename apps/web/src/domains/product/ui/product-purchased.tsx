import type { ProductPurchased } from "@cubby/schemas/product-purchased";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyPopover } from "~/ui/primitives/popover";

export function ProductPurchasedCell({
  purchased,
}: {
  purchased: ProductPurchased | undefined;
}) {
  if (!purchased?.lines.length) {
    return <NoneValue />;
  }
  const { knownUnitCount, orderCount, unknownQuantityCount, lines } = purchased;
  const units =
    unknownQuantityCount === lines.length
      ? "Unknown units"
      : `${unknownQuantityCount > 0 ? "≥" : ""}${formatCount(knownUnitCount, 4)} ${knownUnitCount === 1 ? "unit" : "units"}`;
  const orders = `${formatCount(orderCount)} ${orderCount === 1 ? "order" : "orders"}`;

  return (
    <LazyPopover
      align="end"
      stopPropagation
      trigger={
        <button
          type="button"
          className="whitespace-nowrap tabular-nums underline decoration-border underline-offset-2 hover:decoration-current"
          onClick={(event) => event.stopPropagation()}
        >
          {units} · {orders}
        </button>
      }
      contentClassName="w-96 max-w-[calc(100vw-2rem)]"
      content={() => (
        <div>
          <h3 className="font-medium">Paid purchase lines</h3>
          {unknownQuantityCount > 0 && (
            <p className="text-xs text-muted-foreground">
              {formatCount(unknownQuantityCount)}{" "}
              {unknownQuantityCount === 1 ? "line has" : "lines have"} unknown
              quantities.
            </p>
          )}
          <ul className="mt-2 max-h-64 divide-y divide-border overflow-y-auto">
            {lines.map((line) => (
              <li
                key={line.expenseId}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 py-2"
              >
                <EntityRefLink
                  entity="expense"
                  id={line.expenseId}
                  name={line.expenseName || "Expense line"}
                />
                <span className="self-center text-right tabular-nums">
                  {line.quantity === null
                    ? "Unknown"
                    : formatCount(line.quantity, 4)}
                </span>
                <div className="col-span-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  {line.date && (
                    <span>{formatCalendarDay(line.date, "dateShort")}</span>
                  )}
                  {line.purchase ? (
                    <EntityRefLink
                      entity="purchase"
                      id={line.purchase.id}
                      name={line.purchase.name || "Order"}
                    />
                  ) : (
                    <span>Without a live order</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    />
  );
}
