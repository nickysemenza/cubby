import type { ProductPurchased } from "@cubby/schemas/product-purchased";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyPopover } from "~/ui/primitives/popover";

type PaidLines = Pick<
  ProductPurchased,
  "knownUnitCount" | "unknownQuantityCount" | "lines"
>;

/** Known units, marked as a minimum when some lines state no quantity. */
const paidQuantity = (all: readonly PaidLines[]) => {
  const known = all.reduce(
    (sum, { knownUnitCount }) => sum + knownUnitCount,
    0,
  );
  const unknown = all.some((paid) => paid.unknownQuantityCount > 0);
  const stated = all.some(
    ({ lines, unknownQuantityCount }) => lines.length > unknownQuantityCount,
  );
  return {
    text: stated ? `${unknown ? "≥" : ""}${formatCount(known, 4)}` : "Unknown",
    noun: stated && known === 1 ? "unit" : "units",
  };
};

function PaidLineList({ paid }: { paid: PaidLines }) {
  const { lines, unknownQuantityCount } = paid;
  return (
    <>
      {unknownQuantityCount > 0 && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {countLabel(unknownQuantityCount, "line", { formatted: true })}{" "}
          {unknownQuantityCount === 1 ? "has" : "have"} unknown quantities.
        </p>
      )}
      <ul className="mt-2 divide-y divide-border">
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
              {line.weight ??
                (line.quantity === null
                  ? "Unknown"
                  : formatCount(line.quantity, 4))}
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
    </>
  );
}

export function ProductPurchasedCell({
  purchased,
}: {
  purchased: ProductPurchased | undefined;
}) {
  const viaKits = purchased?.viaKits ?? [];
  if (!purchased || (!purchased.lines.length && !viaKits.length)) {
    return <NoneValue />;
  }
  const hasOwn = purchased.lines.length > 0;
  const own = paidQuantity([purchased]);
  const ownText = purchased.quantityLabel
    ? `${purchased.unknownQuantityCount > 0 ? "≥" : ""}${purchased.quantityLabel}`
    : `${own.text} ${own.noun}`;
  const inKits = paidQuantity(viaKits);
  const via =
    viaKits.length > 1
      ? `via ${countLabel(viaKits.length, "kit", { formatted: true })}`
      : "via kit";
  const orders = countLabel(purchased.orderCount, "order", { formatted: true });

  return (
    <LazyPopover
      align="end"
      stopPropagation
      trigger={
        <button
          type="button"
          className="text-right whitespace-nowrap tabular-nums underline decoration-border underline-offset-2 hover:decoration-current"
          onClick={(event) => event.stopPropagation()}
        >
          {hasOwn && `${ownText} · ${orders}`}
          {hasOwn && viaKits.length > 0 && (
            <>
              {" "}
              <span className="block text-muted-foreground">
                + {inKits.text} {via}
              </span>
            </>
          )}
          {!hasOwn && `${inKits.text} ${inKits.noun} · ${via}`}
        </button>
      }
      contentClassName="w-96 max-w-[calc(100vw-2rem)]"
      content={() => (
        <div className="max-h-80 space-y-4 overflow-y-auto">
          {hasOwn && (
            <section>
              <h3 className="font-medium">Paid purchase lines</h3>
              <PaidLineList paid={purchased} />
            </section>
          )}
          {viaKits.map(({ kit, ...paid }) => (
            <section key={kit.id}>
              <h3 className="flex flex-wrap items-center gap-1 font-medium">
                Came in{" "}
                <EntityRefLink entity="product" id={kit.id} name={kit.name} />
              </h3>
              <PaidLineList paid={paid} />
            </section>
          ))}
        </div>
      )}
    />
  );
}
