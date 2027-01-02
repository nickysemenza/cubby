import {
  dataCheckLabel,
  dataCheckPresentation,
  dataCheckKind,
  dataExceptionReasonLabel,
} from "@cubby/schemas/data-quality";
import type { WorkCauseQueueOutput } from "@cubby/schemas/work-queue";
import { useInfiniteQuery } from "@tanstack/react-query";
import { groupBy } from "es-toolkit";
import { useEffect, useState } from "react";
import { z } from "zod";

import { ReconcileWorkRecord } from "~/domains/browser-companion/ui/chrome-actions";
import { useChromeBridgeStatus } from "~/domains/browser-companion/ui/chrome-bridge";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Disclosure,
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";

type CheckGroup = WorkCauseQueueOutput["causes"][number];

const checkStatus = {
  evidence_wait: "Waiting",
  agent_work: "Unresolved",
  member_hold: "Needs you",
} satisfies Record<CheckGroup["workClass"], string>;

/** Keep the cross-domain summary off the path to the first decision. */
export function WorkChecks() {
  const [open, setOpen] = useState(false);
  return (
    <section
      aria-label="Record checks"
      className="min-w-0 border-t border-hairline-soft"
    >
      <DisclosureRoot state={{ open, onOpenChange: setOpen }}>
        <DisclosureTrigger className="flex w-full items-center justify-between gap-3 py-3 text-sm font-medium pointer-coarse:min-h-11">
          <span>Record checks</span>
          <span className="ml-auto text-xs text-link">
            {open ? "Hide" : "Show open checks"}
          </span>
        </DisclosureTrigger>
        <DisclosureBody>{open ? <CheckGroups /> : null}</DisclosureBody>
      </DisclosureRoot>
    </section>
  );
}

function useCheckSummary(reason?: string[]) {
  const summary = useInfiniteQuery(
    workQueue.causes.infiniteQueryOptions(reason ? { reason } : {}, {
      pageParamSchema: z.string().nullable(),
      initialPageParam: null,
      page: (input, cursor) => ({ ...input, cursor: cursor ?? undefined }),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
    }),
  );
  const { hasNextPage, isFetching, isError, fetchNextPage } = summary;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [
    hasNextPage,
    isFetching,
    isError,
    fetchNextPage,
    summary.data?.pages.length,
  ]);
  return summary;
}

function CheckGroups() {
  const { status } = useChromeBridgeStatus();
  const summary = useCheckSummary();
  const { hasNextPage, isError } = summary;
  const [selected, setSelected] = useState<string>();
  if (summary.isError && !summary.data)
    return <QueryError query={summary} title="Record checks unavailable" />;
  if (!summary.data) return <LoadingLine label="Checking records…" />;
  const groups = summary.data.pages
    .flatMap((page) => page.causes)
    .filter((cause) => cause.count !== 0);
  return (
    <>
      {hasNextPage && !isError && (
        <LoadingLine label="Checking more records…" />
      )}
      {isError || summary.data.pages.some((page) => page.partialReason) ? (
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
        !hasNextPage &&
        groups.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No open checks reported.
          </p>
        )
      )}
      {groups.map((group) => (
        <div key={group.key} className="border-t border-hairline-soft">
          <DisclosureRoot
            state={{
              open: selected === group.key,
              onOpenChange: (next) => setSelected(next ? group.key : undefined),
            }}
          >
            <DisclosureTrigger className="flex w-full items-center justify-between gap-3 py-2 text-left text-sm pointer-coarse:min-h-11">
              <span>{group.label}</span>{" "}
              <span className="ml-auto text-right text-muted-foreground tabular-nums">
                {`${checkStatus[group.workClass]} · ${group.count === null ? "Count unavailable" : formatCount(group.count)}`}
              </span>
            </DisclosureTrigger>
            <DisclosureBody>
              {selected === group.key ? (
                <CheckRecords
                  group={group}
                  browserAvailable={!!status?.connected && !status.paused}
                />
              ) : null}
            </DisclosureBody>
          </DisclosureRoot>
        </div>
      ))}
    </>
  );
}

export function RecentShipmentChecks() {
  const summary = useCheckSummary([
    "shipment-order-gap",
    "shipment-product-photo",
  ]);
  if (summary.isError)
    return <QueryError query={summary} title="Shipment checks unavailable" />;
  const groups = summary.data?.pages
    .flatMap((page) => page.causes)
    .filter((group) => group.count !== 0);
  if (!groups?.length) return null;
  return (
    <section
      aria-label="Recent shipments"
      className="grid gap-1 border-b border-hairline-soft py-2"
    >
      {groups.map((group) => (
        <div key={group.key}>
          <h3 className="text-sm font-medium text-foreground-strong">
            {group.label}{" "}
          </h3>
          <CheckRecords group={group} recent />
        </div>
      ))}
    </section>
  );
}

type Assessment = NonNullable<
  WorkCauseQueueOutput["items"][number]["assessments"]
>[number];
function assessmentLabel({ state, check }: Assessment) {
  if (state === "passed")
    return dataCheckKind[check] === "defect" ? "Passed" : "Found";
  return {
    confirmed_absent: "Confirmed absent",
    waiting: "Waiting",
    unresolved: "Unresolved",
    not_applicable: "Not applicable",
    excepted: "Accepted exception",
    unknown: "Unknown",
  }[state];
}

function CheckDetails({ checks }: { checks: Assessment[] }) {
  return (
    <div className="basis-full">
      <Disclosure summary="Check details">
        <dl className="grid gap-1 py-1 text-xs">
          {checks.map((result) => (
            <div
              key={result.check}
              className="flex flex-wrap justify-between gap-x-4"
            >
              <dt>
                {result.state === "passed"
                  ? dataCheckPresentation[result.check].satisfiedLabel
                  : dataCheckLabel[result.check]}
              </dt>
              <dd className="flex flex-wrap gap-x-2">
                <span>{assessmentLabel(result)}</span>
                {result.reason &&
                  dataExceptionReasonLabel[result.reason] !==
                    assessmentLabel(result) && (
                    <span className="text-muted-foreground">
                      {dataExceptionReasonLabel[result.reason]}
                    </span>
                  )}
                {result.recordedAt && (
                  <time dateTime={result.recordedAt}>
                    {formatInstant(result.recordedAt, "dateShort")}
                  </time>
                )}
              </dd>
            </div>
          ))}
        </dl>
      </Disclosure>
    </div>
  );
}

function CheckRecords({
  group,
  recent = false,
  browserAvailable = false,
}: {
  group: CheckGroup;
  recent?: boolean;
  browserAvailable?: boolean;
}) {
  const read = useInfiniteQuery(
    workQueue.causes.infiniteQueryOptions(
      { cause: group.key, limit: 15, order: recent ? "newest" : "valuable" },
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
  const partial =
    group.partialReason !== undefined ||
    read.data?.pages.some((page) => page.partialReason !== undefined);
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
      <span className="text-xs text-muted-foreground">
        {checkStatus[group.workClass]}
      </span>
      {!recent && (
        <span className="min-w-0 flex-1 basis-48 text-muted-foreground">
          {row.reason}
        </span>
      )}
      {!recent && row.entity && row.id && (
        <ReconcileWorkRecord
          entity={row.entity}
          id={row.id}
          browserAvailable={browserAvailable}
        />
      )}
      {!recent && !!row.assessments?.length && (
        <CheckDetails checks={row.assessments} />
      )}
    </div>
  );
  return (
    <div className="grid gap-2 pb-3 text-sm">
      {read.isPending && <LoadingLine label="Loading records…" />}
      {read.isSuccess && partial && (
        <output className="text-muted-foreground">
          Some records could not be checked.
        </output>
      )}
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
        <InlineLoadFailure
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
        !partial &&
        !rows.size && <p>No open records returned for this check.</p>
      )}
    </div>
  );
}
