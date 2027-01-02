import type {
  ShipmentSalesInput,
  ShipmentSalesOutput,
} from "@cubby/schemas/shipment-fields";
import { dollars } from "@cubby/schemas/values/money";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { shipment } from "~/integrations/tanstack-query/generated/domains/shipment.gen";
import { formatPlainDate } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";

type Sale = ShipmentSalesOutput["sales"][number];
type MoneyColumn = {
  key: "soldForMinor" | "feesMinor" | "otherMinor" | "netMinor" | "paidMinor";
  label: string;
};
const route = "/_authenticated/shipments/sales";
const fixedMoney = (minor: number) =>
  formatCurrency(dollars(minor), 2, { fixedCents: true });
const proceedsColumns = [
  { key: "soldForMinor", label: "Sold for" },
  { key: "feesMinor", label: "Fees + shipping" },
] as const;
const totalColumns = [
  { key: "netMinor", label: "Net" },
  { key: "paidMinor", label: "Paid" },
] as const;

function Gain({ value }: { value: number | null }) {
  if (value === null)
    return <span className="text-muted-foreground">Unknown</span>;
  return (
    <span
      className={cn(
        "font-mono tabular-nums",
        value > 0 && "text-positive",
        value < 0 && "text-destructive",
      )}
    >
      {value > 0 ? "+" : ""}
      {fixedMoney(value)}
    </span>
  );
}

function Seller({ seller }: { seller: Sale["seller"] }) {
  return seller ? (
    <EntityRefLink entity="ledgerParty" id={seller.id} name={seller.name} />
  ) : (
    <span className="text-muted-foreground">Unknown</span>
  );
}

function SaleItems({
  sale,
  moneyColumns,
}: {
  sale: Sale;
  moneyColumns: readonly MoneyColumn[];
}) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      {sale.items.map(({ expense, quantity }) => (
        <div
          key={expense.id}
          className="flex max-w-full min-w-0 items-center gap-1"
        >
          <EntityRefLink entity="expense" id={expense.id} name={expense.name} />
          {quantity !== 1 && (
            <span className="font-mono text-muted-foreground tabular-nums">
              {quantity === null ? "Qty unknown" : `×${quantity}`}
            </span>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        {sale.date && (
          <time dateTime={sale.date}>{formatPlainDate(sale.date)}</time>
        )}
        <EntityRefLink
          entity="purchase"
          id={sale.purchase.id}
          name={sale.purchase.name}
        />
        {sale.shipments.map((parcel) => (
          <EntityRefLink
            key={parcel.id}
            entity="shipment"
            id={parcel.id}
            name={parcel.name}
          />
        ))}
        {sale.shipments.length === 0 &&
          (sale.pickup ? "Pickup" : "No shipment recorded")}
      </div>
      {sale.acquisitionLines.length > 0 && (
        <Disclosure summary="Acquisition records">
          <div className="mt-1 flex flex-wrap gap-1">
            {sale.acquisitionLines.map((line) => (
              <EntityRefLink
                key={line.id}
                entity="expense"
                id={line.id}
                name={line.name}
              />
            ))}
          </div>
        </Disclosure>
      )}
      <div className="flex items-center gap-1 sm:hidden">
        <span className="text-muted-foreground">Seller</span>
        <Seller seller={sale.seller} />
      </div>
      <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1 text-2xs sm:hidden">
        {moneyColumns.map(({ key, label }) => (
          <div key={key}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-mono tabular-nums">
              {sale[key] === null ? "Unknown" : fixedMoney(sale[key])}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function ShipmentsSalesPage() {
  const search = useSearch({ from: route });
  const navigate = useNavigate({ from: "/shipments/sales" });
  const query = useQuery({
    ...shipment.sales.queryOptions({ seller: search.seller }),
    placeholderData: keepPreviousData,
  });
  const data = query.data;
  const showOther = data?.sales.some((sale) => sale.otherMinor !== 0);
  const moneyColumns: MoneyColumn[] = [
    ...proceedsColumns,
    ...(showOther
      ? [{ key: "otherMinor" as const, label: "Other lines" }]
      : []),
    ...totalColumns,
  ];
  const sellers: { id?: ShipmentSalesInput["seller"]; name: string }[] = [
    { name: "Everyone" },
    ...(data?.members ?? []),
    { id: "unknown", name: "Unknown" },
  ];
  const desktopColumn = "hidden sm:table-cell";
  const columns: StaticTableColumn<Sale>[] = [
    {
      id: "item",
      header: "Item",
      cell: (sale) => <SaleItems sale={sale} moneyColumns={moneyColumns} />,
      cellClassName: "py-2 whitespace-normal",
      headProps: { scope: "col" },
    },
    {
      id: "seller",
      header: "Seller",
      cell: ({ seller }) => <Seller seller={seller} />,
      headClassName: desktopColumn,
      cellClassName: desktopColumn,
      headProps: { scope: "col" },
    },
    ...moneyColumns.map(({ key, label }): StaticTableColumn<Sale> => ({
      id: key,
      header: label,
      cell: (sale) =>
        sale[key] === null ? (
          <span className="text-muted-foreground">Unknown</span>
        ) : (
          fixedMoney(sale[key])
        ),
      numeric: true,
      headClassName: desktopColumn,
      cellClassName: desktopColumn,
      headProps: { scope: "col" },
    })),
    {
      id: "gain",
      header: "Gain/loss",
      cell: ({ paidMinor, gainMinor }) =>
        paidMinor !== null && gainMinor === null ? (
          <LazyTooltip content="Some booked lines need clarification">
            <button
              type="button"
              className="inline cursor-help border-0 bg-transparent p-0 text-muted-foreground underline decoration-border decoration-dotted underline-offset-2 focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-ring"
            >
              Unknown
            </button>
          </LazyTooltip>
        ) : (
          <Gain value={gainMinor} />
        ),
      align: "right",
      headClassName: "w-24",
      headProps: { scope: "col" },
    },
  ];

  return (
    <Page title="Sales" variant="list" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <fieldset className="flex flex-wrap items-center gap-1">
            <legend className="sr-only">Seller</legend>
            {sellers.map(({ id, name }) => (
              <Button
                key={id ?? "everyone"}
                size="sm"
                variant={search.seller === id ? "secondary" : "ghost"}
                className="min-h-11 pointer-fine:min-h-0"
                aria-pressed={search.seller === id}
                onClick={() => void navigate({ search: { seller: id } })}
              >
                {name}
              </Button>
            ))}
          </fieldset>
          <span className="text-xs text-muted-foreground">All time · USD</span>
        </div>

        {query.isError ? (
          <QueryError query={query} title="sales" />
        ) : !data || query.isPlaceholderData ? (
          <LoadingLine
            label="Loading sales…"
            className="border-t border-hairline-soft py-4"
          />
        ) : data.sales.length === 0 ? (
          <div className="border-t border-hairline-soft py-4 text-sm text-muted-foreground">
            {search.seller === undefined ? (
              "No sales recorded."
            ) : (
              <Row align="center" gap="sm" wrap>
                <span>No sales for this seller.</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void navigate({ search: {} })}
                >
                  Show everyone
                </Button>
              </Row>
            )}
          </div>
        ) : (
          <>
            <StaticTable
              aria-label="All-time sales ledger"
              className="border-t border-hairline-soft"
              cellClassName="align-top"
              rows={data.sales}
              rowKey={(sale) => sale.purchase.id}
              columns={columns}
            />
            <div
              className="sticky bottom-(--app-chrome-bottom) z-10 flex flex-wrap justify-between gap-x-4 gap-y-1 border-t border-hairline-strong bg-card px-2 py-2 text-xs font-medium"
              aria-live="polite"
            >
              <span>
                {formatCount(data.summary.count)}{" "}
                {data.summary.count === 1 ? "sale" : "sales"} ·{" "}
                {fixedMoney(data.summary.netMinor)} net
              </span>
              <span className="flex gap-2">
                <span>
                  Gain/loss on {formatCount(data.summary.knownCount)} of{" "}
                  {formatCount(data.summary.count)}{" "}
                  {data.summary.count === 1 ? "sale" : "sales"}
                </span>
                <Gain value={data.summary.gainMinor} />
              </span>
            </div>
          </>
        )}
      </div>
    </Page>
  );
}
