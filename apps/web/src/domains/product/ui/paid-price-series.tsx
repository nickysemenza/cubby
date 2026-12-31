import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductPaidPrice } from "@cubby/schemas/product";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { chunk, groupBy } from "es-toolkit";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatCurrency } from "~/lib/number-format";
import { formatUnitPrice } from "~/lib/unit-price-format";
import {
  useSeriesCursor,
  type SeriesCursor,
} from "~/ui/data-ink/series-cursor";
import { EChartRangePill, SparkLine } from "~/ui/data-ink/spark-echarts";
import { SearchField } from "~/ui/forms/search-field";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyPopover, PopoverTitle } from "~/ui/primitives/popover";

function combinePaidPrices(results: UseQueryResult<ProductPaidPrice[]>[]) {
  return {
    lines: results.flatMap((result) => result.data ?? []),
    pending: results.some((r) => r.isPending),
    retrying: results.some((r) => r.isError && r.isFetching),
    erroredIndices: results.flatMap((r, index) => (r.isError ? [index] : [])),
    refetches: results.map((r) => r.refetch),
  };
}

function groupPrices(lines: ProductPaidPrice[]) {
  const dates = [...new Set(lines.map((line) => line.date))].sort();
  const first = Date.parse(dates[0] ?? "");
  const last = Date.parse(dates.at(-1) ?? "");
  const positions = new Map(
    dates.map((date) => [
      date,
      last === first ? 50 : (100 * (Date.parse(date) - first)) / (last - first),
    ]),
  );
  const byProduct = new Map<string, ReturnType<typeof pricePoints>>();
  for (const [id, items] of Object.entries(
    groupBy(lines, (line) => line.productId),
  )) {
    byProduct.set(id, pricePoints(items, positions));
  }
  return { byProduct, positions };
}

function pricePoints(
  items: ProductPaidPrice[],
  positions: Map<string, number>,
) {
  const days = groupBy(items, (item) => item.date);
  const periods = Object.keys(days).sort();
  const points = periods.map((date) => {
    const entries = days[date] ?? [];
    const cost = entries.reduce((sum, line) => sum + line.costMinor, 0);
    const count = entries.reduce((sum, line) => sum + line.quantity, 0);
    return {
      date,
      x: positions.get(date) ?? 0,
      price: cost / 100 / count,
      lines: entries,
    };
  });
  return { periods, points, prices: points.map((point) => point.price) };
}

/** Min, median and max of the per-day paid prices. Needs three receipt
 * days so the median is not just one of the ends. */
function paidPriceRange(prices: readonly number[]) {
  if (prices.length < 3) return null;
  const sorted = [...prices].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const p50 =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { min: sorted[0]!, max: sorted.at(-1)!, p50 };
}

function PaidPriceRange({
  prices,
  value,
}: {
  prices: readonly number[];
  value: number | null;
}) {
  const range = useMemo(() => paidPriceRange(prices), [prices]);
  if (!range) return null;
  return (
    <EChartRangePill
      min={range.min}
      max={range.max}
      p50={range.p50}
      value={value}
      width={56}
      height={16}
      className="hidden sm:block"
      label={
        (value === null ? "" : formatUnitPrice(value) + ", ") +
        "paid " +
        formatUnitPrice(range.min) +
        "–" +
        formatUnitPrice(range.max) +
        " across " +
        prices.length +
        " receipt days, median " +
        formatUnitPrice(range.p50)
      }
    />
  );
}

type ProductRow = EntityFieldEnvelopeRead<"product", "list">;
const Prices = createContext<
  | (ReturnType<typeof groupPrices> & {
      selection: SeriesCursor;
      rows: ProductRow[];
      pending: boolean;
      retrying: boolean;
      failedIds: ReadonlySet<string>;
      retryFailed: () => void;
    })
  | null
>(null);

export function PaidPriceSeries({
  ids,
  rows = [],
  children,
}: {
  ids: string[];
  rows?: ProductRow[];
  children: ReactNode;
}) {
  const batches = useMemo(() => chunk(ids, 100), [ids]);
  const { lines, pending, retrying, erroredIndices, refetches } = useQueries({
    queries: batches.map((batch) =>
      product.paidPrices.queryOptions({ ids: batch }),
    ),
    combine: combinePaidPrices,
  });
  const failedIds = useMemo(() => {
    const failed = new Set<string>();
    for (const index of erroredIndices) {
      for (const id of batches[index] ?? []) failed.add(id);
    }
    return failed;
  }, [batches, erroredIndices]);
  const retryFailed = useCallback(() => {
    for (const index of erroredIndices) {
      void refetches[index]?.();
    }
  }, [erroredIndices, refetches]);
  const grouped = useMemo(() => groupPrices(lines), [lines]);
  const selection = useSeriesCursor((period) => grouped.positions.has(period));
  const value = useMemo(
    () => ({
      ...grouped,
      rows,
      selection,
      pending,
      retrying,
      failedIds,
      retryFailed,
    }),
    [grouped, rows, selection, pending, retrying, failedIds, retryFailed],
  );
  return <Prices.Provider value={value}>{children}</Prices.Provider>;
}

export function PaidPriceCell({ id }: { id: string }) {
  const context = useContext(Prices);
  const series = context?.byProduct.get(id);
  if (!series && context?.failedIds.has(id)) {
    const label = context.retrying
      ? SHARED_COPY.loading.retrying
      : SHARED_COPY.failure.retry;
    // A failed cell must not outgrow the loaded column, or every column shifts.
    return (
      <output
        className="inline-flex items-center justify-end gap-1 text-xs text-warning-ink"
        title="Receipts unavailable"
      >
        <WarningIcon aria-hidden className="size-3.5 shrink-0" />
        <span>
          <span className="sr-only">Receipts </span>Unavailable
        </span>
        <Button
          type="button"
          variant="link"
          size="xs"
          className="h-auto px-0"
          aria-label={label}
          title={label}
          disabled={context.retrying}
          onClick={(event) => {
            event.stopPropagation();
            context.retryFailed();
          }}
        >
          <RefreshIcon aria-hidden className="size-3" />
        </Button>
      </output>
    );
  }
  if (!series && context?.pending) return <LoadingLine />;
  if (!context || !series)
    return <NoneValue title="No dated item purchases with known quantity" />;
  const { selection, positions } = context;
  const { points, periods } = series;
  const cursor = selection.cursor?.period;
  const date = cursor && positions.has(cursor) ? cursor : periods.at(-1);
  if (!date) return null;
  const day = points.find((point) => point.date === date);
  const describe = (index: number) => {
    const point = points[index];
    return point
      ? point.date + " · " + formatUnitPrice(point.price) + " per stock unit"
      : "No observation";
  };
  return (
    <div className="flex items-center justify-end gap-2 font-mono text-xs tabular-nums">
      {points.length > 1 ? (
        <SparkLine
          points={points.map(({ date, x, price }) => ({
            date,
            x,
            value: price,
          }))}
          selection={selection}
          positions={positions}
          date={date}
          label="Receipt prices per stock unit"
          describe={describe}
          periods={periods}
        />
      ) : null}
      <PaidPriceRange prices={series.prices} value={day?.price ?? null} />
      {!day ? (
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <span aria-hidden="true">—</span>
          <span className="sr-only">No receipt on </span>
          {date}
        </span>
      ) : (
        <LazyPopover
          stopPropagation
          trigger={
            <button
              type="button"
              className="inline-flex min-h-6 items-center justify-end gap-1.5 text-link pointer-coarse:min-h-10"
              aria-label={
                "Inspect purchases on " +
                date +
                ", " +
                formatUnitPrice(day.price) +
                " per stock unit"
              }
            >
              <span>{formatUnitPrice(day.price)}</span>
              <span className="text-2xs text-muted-foreground">
                {points.length === 1 ? date : date.slice(5)}
              </span>
            </button>
          }
          content={() => (
            <div className="grid gap-2 text-sm">
              <PopoverTitle>Paid per stock unit · {date}</PopoverTitle>
              {day.lines.map((line) => (
                <div
                  className="flex items-center justify-between gap-2"
                  key={line.expenseId}
                >
                  <EntityRefLink
                    entity="expense"
                    id={line.expenseId}
                    name={line.expenseName}
                  />
                  <span className="font-mono">
                    {formatCurrency(line.costMinor / 100)} ÷ {line.quantity}
                  </span>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">
                Up to 24 recent dated receipt lines. Same-day prices are
                weighted by quantity.
              </p>
              {selection.cursor ? (
                <button
                  type="button"
                  className="text-link"
                  onClick={selection.clear}
                >
                  Return to latest
                </button>
              ) : null}
            </div>
          )}
        />
      )}
    </div>
  );
}

export function PriceComparison() {
  return (
    <LazyPopover
      stopPropagation
      contentClassName="w-[min(35rem,calc(100vw-1rem))] normal-case text-left font-sans font-normal tracking-normal"
      trigger={
        <button
          type="button"
          className="text-link hover:underline pointer-coarse:min-h-11"
        >
          Compare
        </button>
      }
      content={() => <CompareLoadedProducts />}
    />
  );
}

function CompareLoadedProducts() {
  const context = useContext(Prices);
  const [base, setBase] = useState<string>();
  const [term, setTerm] = useState("");
  const rows = context?.rows ?? [];
  const reference = rows.find((row) => row.id === base) ?? rows[0];
  if (!reference || !context) return <p>No products to compare.</p>;
  const prices = fieldValueOf(reference.fields.unitPrice);
  const mass = prices?.perGram != null;
  const basis = mass ? "100 g" : prices?.natural?.unit;
  const compare = rows.map((row) => {
    const value = fieldValueOf(row.fields.unitPrice);
    const unit = mass
      ? value?.perGram == null
        ? null
        : value.perGram * 100
      : basis && value?.natural?.unit === basis
        ? value.natural.price
        : null;
    const history = context.byProduct.get(row.id);
    const paid = history?.points.at(-1);
    const cost = fieldValueOf(row.fields.cost);
    const valuation = cost?.kind === "item" ? cost.amount : null;
    return {
      row,
      paid,
      valuation,
      unit,
      reason: !value || !basis ? "No basis" : "Incompatible",
    };
  });
  const anchor = compare.find((item) => item.row.id === reference.id);
  const needle = term.trim().toLowerCase();
  const matches = compare
    .filter(
      ({ row }) =>
        row.id !== reference.id && row.name.toLowerCase().includes(needle),
    )
    .sort(
      (a, b) =>
        (a.unit ?? Infinity) - (b.unit ?? Infinity) ||
        a.row.name.localeCompare(b.row.name),
    );
  return (
    <div className="grid gap-2 text-sm">
      <PopoverTitle>Compare loaded products</PopoverTitle>
      <SearchField
        label="Find an alternative"
        value={term}
        onChange={setTerm}
      />
      <p className="text-xs text-muted-foreground">
        Select a reference. Unit prices average purchases, kit shares, and saved
        Prices. Valuation is what was paid per item (else the best saved Price).
        Paid is the latest receipt per stock unit (a pack for packaged items).{" "}
        {basis === "each" && "Pack sizes may differ."}
      </p>
      <div className="max-h-[50vh] overflow-auto text-xs tabular-nums">
        <div className="sticky top-0 grid grid-cols-[minmax(0,1.4fr)_1fr_1fr_1fr] gap-1 border-b border-border bg-sheet py-1 text-right font-medium">
          <span className="text-left">Reference + {matches.length}</span>
          <span>{basis ? "Per " + basis : "Unit price"}</span>
          <span>Valuation</span>
          <span>Paid</span>
        </div>
        {[anchor, ...matches].map(
          (item) =>
            item && (
              <button
                type="button"
                key={item.row.id}
                onClick={() => setBase(item.row.id)}
                aria-pressed={item === anchor}
                className="grid w-full grid-cols-[minmax(0,1.4fr)_1fr_1fr_1fr] items-baseline gap-1 border-b border-border py-2 text-right wrap-anywhere hover:bg-row-hover aria-pressed:bg-well pointer-coarse:min-h-11"
              >
                <span className="text-left">
                  {item === anchor ? "✓ " : ""}
                  {item.row.name}
                </span>
                <span>
                  {item.unit === null
                    ? item.reason
                    : formatUnitPrice(item.unit)}
                </span>
                <span>
                  {item.valuation == null
                    ? "—"
                    : formatUnitPrice(item.valuation)}
                </span>
                <span>
                  {item.paid ? (
                    <>
                      {formatUnitPrice(item.paid.price)}
                      <span className="block text-muted-foreground">
                        {item.paid.date}
                      </span>
                    </>
                  ) : context.pending ? (
                    <LoadingLine />
                  ) : context.failedIds.has(item.row.id) ? (
                    "Unavailable"
                  ) : (
                    <NoneValue />
                  )}
                </span>
              </button>
            ),
        )}
      </div>
    </div>
  );
}
