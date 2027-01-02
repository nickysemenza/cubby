import { NO_PAYMENT_FOUND_PAGE_SIZE } from "@cubby/schemas/no-payment-found";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { purchase } from "~/integrations/tanstack-query/generated/domains/purchase.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

const route = getRouteApi("/_authenticated/purchases/no-payment-found");
const currency = (cents: number) =>
  formatCurrency(cents / 100, 2, { fixedCents: true });

export function NoPaymentFoundPage() {
  const scope = route.useSearch();
  const page = scope.page ?? 1;
  const query = useQuery(
    purchase.noPaymentFound.queryOptions({ ...scope, page }),
  );
  const data = query.data;
  const pageCount = Math.ceil((data?.count ?? 0) / NO_PAYMENT_FOUND_PAGE_SIZE);

  return (
    <Page variant="list" title="No payment found" layout="full">
      <div className="mx-auto max-w-3xl space-y-4 px-4 py-4 md:px-6">
        <Link to="/purchases" className="text-sm text-link hover:underline">
          All purchases
        </Link>
        <p className="text-sm text-muted-foreground">
          {formatCalendarDay(scope.dateFrom, "dateShort")} to{" "}
          {formatCalendarDay(scope.dateTo, "dateShort")}
        </p>
        {query.isError ? (
          <QueryError query={query} title="orders" />
        ) : data === undefined ? (
          <LoadingLine label="Loading orders…" />
        ) : data.count === 0 ? (
          <p className="text-sm text-muted-foreground">
            All orders in this spending selection matched to a payment.
          </p>
        ) : (
          <>
            <p className="text-sm tabular-nums">
              <span className="font-mono">
                {formatCurrency(data.totalCents / 100)}
              </span>{" "}
              across {formatCount(data.count)}{" "}
              {data.count === 1 ? "order" : "orders"} in this spending selection
            </p>
            <ul className="divide-y divide-border border-y border-border">
              {data.orders.map((order) => (
                <li
                  key={order.id}
                  className="flex min-h-11 flex-wrap items-center justify-between gap-2 py-2"
                >
                  <EntityRefLink
                    entity="purchase"
                    id={order.id}
                    name={order.name}
                  />
                  <div className="flex items-center gap-4 text-sm tabular-nums">
                    {order.date && (
                      <time
                        dateTime={order.date}
                        className="font-mono text-muted-foreground"
                      >
                        {formatCalendarDay(order.date, "dateShort")}
                      </time>
                    )}
                    <span className="font-mono">{currency(order.cents)}</span>
                  </div>
                </li>
              ))}
            </ul>
            {pageCount > 1 && (
              <nav
                aria-label="Orders pages"
                className="flex items-center justify-between gap-2"
              >
                {page > 1 && (
                  <Button
                    variant="outline"
                    nativeButton={false}
                    render={
                      <Link
                        to="/purchases/no-payment-found"
                        search={{
                          ...scope,
                          page: Math.min(page - 1, pageCount),
                        }}
                      />
                    }
                  >
                    Previous
                  </Button>
                )}
                <span className="text-sm text-muted-foreground tabular-nums">
                  Page {formatCount(Math.min(page, pageCount))} of{" "}
                  {formatCount(pageCount)}
                </span>
                {page < pageCount && (
                  <Button
                    variant="outline"
                    nativeButton={false}
                    render={
                      <Link
                        to="/purchases/no-payment-found"
                        search={{ ...scope, page: page + 1 }}
                      />
                    }
                  >
                    Next
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </div>
    </Page>
  );
}
