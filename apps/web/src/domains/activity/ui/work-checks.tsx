import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { groupBy } from "es-toolkit";
import { useState } from "react";
import { z } from "zod";

import { ReconcileWorkRecord } from "~/domains/browser-companion/ui/chrome-actions";
import { useChromeBridgeStatus } from "~/domains/browser-companion/ui/chrome-bridge";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";

/** Keep the cross-domain summary off the path to the first decision. */
export function WorkChecks() {
  const [open, setOpen] = useState(false);
  return (
    <section
      aria-label="Record checks"
      className="min-w-0 border-t border-hairline-soft"
    >
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-baseline justify-between gap-3 py-3 text-sm font-medium"
        onClick={() => setOpen(!open)}
      >
        Record checks{" "}
        <span className="text-xs text-link">
          {open ? "Hide" : "Show missing evidence"}
        </span>
      </button>
      {open && <CheckGroups />}
    </section>
  );
}

function CheckGroups() {
  const { status } = useChromeBridgeStatus();
  const summary = useQuery(workQueue.causes.queryOptions({}));
  const [selected, setSelected] = useState<string>();
  if (summary.isError)
    return (
      <ErrorDisplay
        error={summary.error}
        title="Record checks unavailable"
        onRetry={() => void summary.refetch()}
      />
    );
  if (!summary.data) return <output>Checking records…</output>;
  const groups = summary.data.causes.filter((cause) => cause.count !== 0);
  return (
    <>
      {summary.data.partialReason ? (
        <output className="text-sm text-muted-foreground">
          Some checks are unavailable.{" "}
          <button
            type="button"
            className="text-link"
            onClick={() => void summary.refetch()}
          >
            Try again
          </button>
        </output>
      ) : (
        groups.length === 0 && (
          <p className="text-sm text-muted-foreground">No open checks.</p>
        )
      )}
      {groups.map((group) => (
        <div key={group.key} className="border-t border-hairline-soft">
          <button
            className="flex w-full justify-between gap-3 py-2 text-left text-sm"
            type="button"
            aria-expanded={selected === group.key}
            onClick={() =>
              setSelected(selected === group.key ? undefined : group.key)
            }
          >
            {group.label}
            <span className="text-muted-foreground tabular-nums">
              {group.count === null
                ? "Check records"
                : formatCount(group.count)}
            </span>
          </button>
          {selected === group.key && (
            <CheckRecords
              cause={group.key}
              canReconcile={!!status?.connected && !status.paused}
            />
          )}
        </div>
      ))}
    </>
  );
}

export function RecentShipmentChecks() {
  const summary = useQuery(
    workQueue.causes.queryOptions({
      reason: ["shipment-order-gap", "shipment-product-photo"],
    }),
  );
  if (summary.isError)
    return (
      <ErrorDisplay
        error={summary.error}
        title="Shipment checks unavailable"
        onRetry={() => void summary.refetch()}
      />
    );
  const groups = summary.data?.causes.filter((group) => group.count !== 0);
  if (!groups?.length) return null;
  return (
    <section
      aria-label="Recent shipments"
      className="grid gap-1 border-b border-hairline-soft py-2"
    >
      {groups.map((group) => (
        <div key={group.key}>
          <h3 className="text-sm font-medium text-foreground-strong">
            {group.label}
          </h3>
          <CheckRecords cause={group.key} recent />
        </div>
      ))}
    </section>
  );
}

function CheckRecords({
  cause,
  recent = false,
  canReconcile = false,
}: {
  cause: string;
  recent?: boolean;
  canReconcile?: boolean;
}) {
  const read = useInfiniteQuery(
    workQueue.causes.infiniteQueryOptions(
      { cause, limit: 15, order: recent ? "newest" : "valuable" },
      {
        pageParamSchema: z.string().nullable(),
        initialPageParam: null,
        page: (input, cursor) => ({ ...input, cursor: cursor ?? undefined }),
        getNextPageParam: (last) => last.nextCursor ?? undefined,
      },
    ),
  );
  const rows = new Map(
    read.data?.pages.flatMap((page) =>
      page.items.map((row) => [row.key, row] as const),
    ),
  );
  const [expanded, setExpanded] = useState(!recent);
  type Row = NonNullable<typeof read.data>["pages"][number]["items"][number];
  const groups = Object.values(
    groupBy([...rows.values()], (row) =>
      recent && row.key.startsWith("shipment-order-gap:")
        ? (row.key.split(":")[1] ?? row.key)
        : row.key,
    ),
  );
  const renderRow = (row: Row) => (
    <div
      key={row.key}
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1"
    >
      {row.id && row.entity && (
        <EntityRefLink entity={row.entity} id={row.id} name={row.name} />
      )}
      {!recent && (
        <span className="min-w-0 flex-1 basis-48 text-muted-foreground">
          {row.reason}
        </span>
      )}
      {canReconcile && row.entity && row.id && (
        <ReconcileWorkRecord entity={row.entity} id={row.id} />
      )}
      {row.id && (
        <Link
          className="text-link hover:underline"
          to="/work"
          search={{ piRecord: row.id }}
        >
          Ask Pi
        </Link>
      )}
    </div>
  );
  return (
    <div className="grid gap-2 pb-3 text-sm">
      {read.isPending && <output>Loading records…</output>}
      {recent && rows.size > 0 && (
        <p className="text-xs text-muted-foreground">
          {rows.values().next().value?.reason}
        </p>
      )}
      {groups.slice(0, expanded ? groups.length : 3).map(
        ([head, ...siblings]) =>
          head && (
            <div key={head.key}>
              {renderRow(head)}
              {!!siblings.length && (
                <Disclosure
                  summary={
                    formatCount(siblings.length) +
                    " more with this order number"
                  }
                >
                  {siblings.map(renderRow)}
                </Disclosure>
              )}
            </div>
          ),
      )}
      {!expanded && groups.length > 3 && (
        <Button variant="outline" size="sm" onClick={() => setExpanded(true)}>
          Show more checks
        </Button>
      )}
      {read.isError ? (
        <ErrorDisplay
          title="Couldn’t load records"
          error={read.error}
          onRetry={() =>
            void (read.isFetchNextPageError
              ? read.fetchNextPage()
              : read.refetch())
          }
        />
      ) : read.hasNextPage && (expanded || groups.length <= 3) ? (
        <Button
          size="sm"
          variant="outline"
          disabled={read.isFetchingNextPage}
          onClick={() => void read.fetchNextPage()}
        >
          Show more
        </Button>
      ) : (
        read.isSuccess &&
        !rows.size && <p>No remaining records in this group.</p>
      )}
    </div>
  );
}
