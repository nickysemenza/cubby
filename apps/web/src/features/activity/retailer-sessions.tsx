import type { RetailerShortlistOut } from "@cubby/schemas/retailer-capture";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatInstant, formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

type Session = RetailerShortlistOut["retailers"][number];
const sessionKey = (session: Session) =>
  session.vendorId + "/" + (session.account?.id ?? "unassigned");
const labels = {
  laptop: ["Retailer visits", "No verified accounts need a visit."],
  engineering: [
    "Extraction review",
    "No order captures need extraction review.",
  ],
  unassigned: ["Unverified accounts", "All remaining orders have an account."],
} as const;
const pageSize = 20;

function orderHistory(session: Session) {
  if (!session.ordersListUrl || !URL.canParse(session.ordersListUrl))
    return null;
  const url = new URL(session.ordersListUrl);
  return url.protocol === "https:" && !url.username && !url.password
    ? url.href
    : null;
}

export function RetailerSessions({ lane }: { lane: keyof typeof labels }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [title, empty] = labels[lane];
  const read = useQuery({
    ...work.retailerShortlist.queryOptions({
      lane,
      offset,
      limit: pageSize,
      order: "unitemized_amount",
      ordersPerRetailer: 25,
      includeReceiptOnly: false,
    }),
    refetchOnWindowFocus: "always",
  });
  if (read.isError)
    return (
      <ErrorDisplay
        title={title}
        error={read.error}
        onRetry={() => void read.refetch()}
      />
    );
  if (!read.data) return <output>Loading {title.toLowerCase()}…</output>;
  const { retailers, totalSessions } = read.data;
  const active =
    retailers.find((item) => sessionKey(item) === selected) ?? retailers[0];
  const url = active && lane === "laptop" ? orderHistory(active) : null;
  return (
    <section aria-label={title} className="grid min-w-0 gap-2">
      <div className="flex items-center gap-2">
        <h2 className="font-medium">
          {title} · {totalSessions}
        </h2>
        <Button
          size="xs"
          variant="outline"
          className="ml-auto"
          disabled={read.isFetching}
          onClick={() => void read.refetch()}
        >
          {read.isFetching ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      {active ? (
        <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[minmax(16rem,1fr)_2fr]">
          <div className="divide-y divide-border overflow-hidden rounded-sheet border border-border bg-card">
            {retailers.map((session) => (
              <button
                key={sessionKey(session)}
                type="button"
                aria-pressed={session === active}
                onClick={() => setSelected(sessionKey(session))}
                className="grid w-full gap-1 px-3 py-2 text-left hover:bg-muted aria-pressed:bg-muted"
              >
                <span className="font-medium">{session.vendorName}</span>
                <span className="text-xs text-muted-foreground">
                  {session.account?.memberName ?? "Account unconfirmed"} ·{" "}
                  {session.openPurchaseCount}{" "}
                  {session.openPurchaseCount === 1 ? "order" : "orders"} ·{" "}
                  {formatCurrency(session.openTotalAmount)}
                </span>
              </button>
            ))}
          </div>
          <SunroomSheet className="grid min-w-0 gap-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium">{active.vendorName}</h3>
              {active.account && (
                <EntityRefLink
                  entity="vendorAccount"
                  id={active.account.id}
                  name={active.account.memberName}
                />
              )}
              {active.oldestPurchaseDate && (
                <span className="text-xs text-muted-foreground">
                  Oldest {formatPlainDate(active.oldestPurchaseDate)}
                </span>
              )}
            </div>
            <p>{active.purchases[0]?.evidence}</p>
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="w-fit text-link hover:underline"
              >
                Open order history
              </a>
            )}
            <ul className="divide-y divide-border">
              {active.purchases.map((item) => (
                <li
                  key={item.purchaseId}
                  className="flex flex-wrap items-center gap-2 py-2"
                >
                  <EntityRefLink
                    entity="purchase"
                    id={item.purchaseId}
                    name={
                      item.description ?? item.orderNumber ?? active.vendorName
                    }
                  />
                  {item.purchaseDate && (
                    <span className="text-xs">
                      {formatPlainDate(item.purchaseDate)}
                    </span>
                  )}
                  <span className="ml-auto font-mono tabular-nums">
                    {formatCurrency(item.amount)}
                  </span>
                  {item.quality && (
                    <WhyValue
                      entity="purchase"
                      id={item.purchaseId}
                      field="dataQuality"
                      label="Purchase checks"
                      surface="list"
                      trigger={
                        item.quality.score == null
                          ? item.quality.exempt
                            ? "All exempt"
                            : "Not assessed"
                          : `${item.quality.score}/100 · ${item.quality.passed} of ${item.quality.passed + item.quality.missing}`
                      }
                    />
                  )}
                  {item.evidence !== active.purchases[0]?.evidence && (
                    <span className="basis-full text-xs">{item.evidence}</span>
                  )}
                  {item.lastAttemptAt && (
                    <span className="basis-full text-xs text-muted-foreground">
                      {item.source?.replaceAll("_", " ") ?? "Last intake"} ·{" "}
                      {formatInstant(item.lastAttemptAt, "timestampExact")}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {active.openPurchaseCount > active.purchases.length && (
              <p>
                Showing {active.purchases.length} of {active.openPurchaseCount}{" "}
                orders. Refresh after capture to see remaining orders.
              </p>
            )}
          </SunroomSheet>
        </div>
      ) : (
        <p className="text-muted-foreground">
          {offset > 0 ? "This page has cleared." : empty}
        </p>
      )}
      {(offset > 0 || totalSessions > pageSize) && (
        <div className="flex gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={!offset}
            onClick={() => setOffset(offset - pageSize)}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={offset + pageSize >= totalSessions}
            onClick={() => setOffset(offset + pageSize)}
          >
            Next
          </Button>
        </div>
      )}
    </section>
  );
}
