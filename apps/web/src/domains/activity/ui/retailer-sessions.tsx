import type { RetailerShortlistOut } from "@cubby/schemas/retailer-capture";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatInstant, formatPlainDate } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";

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
  return <RetailerSessionPage key={lane} lane={lane} />;
}

function RetailerSessionPage({ lane }: { lane: keyof typeof labels }) {
  const [offset, setOffset] = useState(0);
  const [orderOffset, setOrderOffset] = useState(0);
  const orderPageSize = 25;
  const [selected, setSelected] = useState<string>();
  const [title, empty] = labels[lane];
  const read = useQuery(
    work.retailerShortlist.queryOptions({
      lane,
      offset,
      limit: pageSize,
      order: "unitemized_amount",
      ordersPerRetailer: orderPageSize,
      orderOffset,
      includeReceiptOnly: false,
    }),
  );
  if (!read.data)
    return read.isError ? (
      <QueryError query={read} title={title} />
    ) : (
      <LoadingLine label={`Loading ${title.toLowerCase()}…`} />
    );
  const { retailers, totalSessions } = read.data;
  const active =
    retailers.find((item) => sessionKey(item) === selected) ?? retailers[0];
  if (orderOffset > 0 && (!active || sessionKey(active) !== selected)) {
    setOrderOffset(0);
    setSelected(active ? sessionKey(active) : undefined);
    return null;
  }
  const url = active && lane === "laptop" ? orderHistory(active) : null;
  return (
    <section aria-label={title} className="grid min-w-0 gap-2">
      <div className="flex items-center gap-2">
        <h2 className="font-medium tabular-nums">
          {title} · {formatCount(totalSessions)}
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
      <p className="text-xs text-muted-foreground">
        Observed{" "}
        {formatInstant(
          new Date(read.dataUpdatedAt).toISOString(),
          "timestampExact",
        )}
      </p>
      {read.isError ? (
        <QueryError query={read} title={`${title} refresh`} />
      ) : null}
      {active ? (
        <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[minmax(16rem,1fr)_2fr]">
          <div className="divide-y divide-border overflow-hidden rounded-sheet border border-border bg-card">
            {retailers.map((session) => (
              <button
                key={sessionKey(session)}
                type="button"
                aria-pressed={session === active}
                onClick={() => {
                  setOrderOffset(0);
                  setSelected(sessionKey(session));
                }}
                className="grid w-full gap-1 px-3 py-2 text-left outline-none hover:bg-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-row-current"
              >
                <span className="font-medium">{session.vendorName}</span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {session.account?.memberName ?? "Account unconfirmed"} ·{" "}
                  {countLabel(session.openPurchaseCount, "order", {
                    formatted: true,
                  })}{" "}
                  · {formatCurrency(session.openTotalAmount)}
                </span>
              </button>
            ))}
          </div>
          <Panel tone="default" flush className="grid min-w-0 gap-3 p-4">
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
                className="inline-flex w-fit items-center gap-1 text-link hover:underline"
              >
                Open order history
                <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0" />
                <span className="sr-only"> (opens in new tab)</span>
              </a>
            )}
            {lane === "laptop" && (
              <a
                href="#retailer-files"
                className="w-fit text-link hover:underline"
              >
                Preview a retailer file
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
                  {(item.evidence !== active.purchases[0]?.evidence ||
                    item.lastAttemptAt) && (
                    <span className="flex basis-full flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      {item.evidence !== active.purchases[0]?.evidence ? (
                        <span className="text-foreground">{item.evidence}</span>
                      ) : null}
                      {item.lastAttemptAt ? (
                        <span className="font-mono text-2xs tabular-nums">
                          {item.source?.replaceAll("_", " ") ?? "Last intake"} ·{" "}
                          {formatInstant(item.lastAttemptAt, "timestampExact")}
                        </span>
                      ) : null}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {(orderOffset > 0 || active.openPurchaseCount > orderPageSize) && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!orderOffset}
                  onClick={() =>
                    setOrderOffset(Math.max(0, orderOffset - orderPageSize))
                  }
                >
                  Previous orders
                </Button>
                <span className="tabular-nums">
                  {active.purchases.length
                    ? `${formatCount(orderOffset + 1)}–${formatCount(orderOffset + active.purchases.length)} of ${formatCount(active.openPurchaseCount)}`
                    : "This page has cleared."}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={
                    orderOffset + orderPageSize >= active.openPurchaseCount
                  }
                  onClick={() => {
                    setSelected(sessionKey(active));
                    setOrderOffset(orderOffset + orderPageSize);
                  }}
                >
                  Next orders
                </Button>
              </div>
            )}
          </Panel>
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
            onClick={() => {
              setOrderOffset(0);
              setOffset(offset - pageSize);
            }}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={offset + pageSize >= totalSessions}
            onClick={() => {
              setOrderOffset(0);
              setOffset(offset + pageSize);
            }}
          >
            Next
          </Button>
        </div>
      )}
    </section>
  );
}
