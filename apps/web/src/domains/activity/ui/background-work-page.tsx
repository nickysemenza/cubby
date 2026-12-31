import type { BackgroundWork } from "@cubby/schemas/background-work";
import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type { RecordStage } from "@cubby/schemas/field-provenance";
import { AGENT_AUTHORIZATION_WAIT } from "@cubby/schemas/import-run-agent";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { AuthorizeAgentLink } from "~/domains/run/ui/authorize-agent-link";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";

import {
  BackgroundWorkSummary,
  workGroupMatchesFilter,
  type BackgroundWorkFilter,
} from "./background-work-summary";

const PAGE_SIZE = 50;
const STATES = ["active", "eligible", "waiting"] as const;
const STATE_LABELS = {
  active: "Claimed",
  eligible: "Ready",
  waiting: "Waiting",
};
// The household zone is Pacific, the schedule's declared zone.
const at = (value: string) => formatInstant(value, "dateShortTime");

/** Phone rows stack their cells; the header names them only on wider screens. */
const STACKED_TABLE =
  "table-auto text-sm max-md:block max-md:[&>tbody]:block max-md:[&>thead]:sr-only";
const STACKED_ROW =
  "max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1 max-md:py-2";
const CELL = "whitespace-normal align-top max-md:block max-md:p-0";

type WorkRecord = NonNullable<BackgroundWork["items"][number]["record"]>;
type WorkGroup = BackgroundWork["groups"][number];
type Drain = NonNullable<BackgroundWork["drain"]>;

/**
 * Re-read while a sweep drains or a worker holds a lease, so progress moves on
 * its own. An idle snapshot never polls: an open tab must not keep Neon awake.
 */
const LIVE_REFRESH_MS = 15_000;

const DRAIN_STATE = {
  admitting: {
    option: { label: "Admitting", stage: "working" },
    phase: "active",
  },
  draining: {
    option: { label: "Draining", stage: "working" },
    phase: "active",
  },
  idle: { option: { label: "Idle", stage: "done" }, phase: "finished" },
  failed: { option: { label: "Failed", stage: "stuck" }, phase: "needs" },
} as const satisfies Record<
  Drain["phase"],
  { option: { label: string; stage: RecordStage }; phase: EntityPhase }
>;

function drainIsLive(drain: Drain | null | undefined) {
  return drain?.phase === "admitting" || drain?.phase === "draining";
}

function workIsLive(data: BackgroundWork | undefined) {
  return Boolean(
    data &&
    (drainIsLive(data.drain) ||
      data.groups.some((group) => group.state === "active")),
  );
}

/** The current sweep: its phase, how many items it has processed, and when it began. */
function DrainProgress({ drain }: { drain: Drain }) {
  const state = DRAIN_STATE[drain.phase];
  return (
    <Section headingAs="h2" title="Sweep">
      <Facts
        layout="inline"
        facts={[
          {
            label: "Phase",
            value: <StateBadge option={state.option} phase={state.phase} />,
          },
          {
            label: "Processed",
            value: formatCount(drain.processed),
            className: "font-mono tabular-nums",
          },
          {
            label: "Started",
            value: at(drain.startedAt),
            className: "font-mono tabular-nums",
          },
        ]}
      />
    </Section>
  );
}

/**
 * A target's distinct records: work about a Run names that Run as both its
 * record and its Run, which reads once.
 */
function targetRecords(target: {
  record: WorkRecord | null;
  run: WorkRecord | null;
}): WorkRecord[] {
  const { record, run } = target;
  if (!record) return run ? [run] : [];
  return run && (run.entity !== record.entity || run.id !== record.id)
    ? [record, run]
    : [record];
}
function Target({
  record,
  className,
}: {
  record: WorkRecord;
  className?: string;
}) {
  return <EntityRefLink {...record} className={className} />;
}

function GroupItems({
  group,
  observedAt,
  onRun,
  running,
}: {
  group: WorkGroup;
  observedAt: string;
  onRun: (id: string) => void;
  running: boolean;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...machinery.backgroundWork.queryOptions({
      groupKey: group.id,
      limit: PAGE_SIZE,
      cursor,
    }),
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const previousObservation = useRef(observedAt);
  const { refetch } = query;
  useEffect(() => {
    if (previousObservation.current === observedAt) return;
    previousObservation.current = observedAt;
    void refetch();
  }, [observedAt, refetch]);
  if (query.isError) return <QueryError query={query} title="work items" />;
  if (!query.data) return <output>Reading work items…</output>;
  if (query.data.partialReason)
    return (
      <output>
        This group’s items are temporarily unavailable. Refresh to try again.
      </output>
    );
  const items = query.data.items;
  const baseline =
    query.data.groups.find((candidate) => candidate.id === group.id) ?? group;
  const showDetails = items.some(
    (item) =>
      item.label !== baseline.label ||
      item.state !== baseline.state ||
      item.reason !== baseline.reason,
  );
  const showTiming = items.some(
    (item) => item.eligibleAt !== baseline.nextEligibleAt,
  );
  const showActions = items.some((item) => item.canRunNow);
  const nextCursor = query.data.nextCursor;
  const hasAnotherPage = cursors.length > 0 || Boolean(nextCursor);
  const columns: StaticTableColumn<(typeof items)[number]>[] = [
    {
      id: "target",
      header: "Target",
      cellClassName: `${CELL} max-md:flex max-md:items-center`,
      cell: (item) => {
        const records = targetRecords(item);
        return records.length ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {records.map((record) => (
              <Target
                key={`${record.entity}:${record.id}`}
                record={record}
                className="max-md:min-h-11"
              />
            ))}
          </div>
        ) : (
          <span className="text-muted-foreground">
            Target selected when work starts
          </span>
        );
      },
    },
    {
      id: "details",
      header: "Different details",
      hidden: !showDetails,
      cellClassName: `${CELL} max-md:col-span-2`,
      cellProps: (item) =>
        item.label === baseline.label &&
        item.state === baseline.state &&
        item.reason === baseline.reason
          ? { className: "max-md:hidden" }
          : {},
      cell: (item) => (
        <>
          {item.label !== baseline.label ? (
            <span className="mr-2 font-medium">{item.label}</span>
          ) : null}
          {item.state !== baseline.state ? (
            <span className="mr-2">{STATE_LABELS[item.state]}</span>
          ) : null}
          {item.reason !== baseline.reason ? item.reason : null}
        </>
      ),
    },
    {
      id: "timing",
      header: "Different opportunity",
      hidden: !showTiming,
      cellClassName: `${CELL} text-muted-foreground tabular-nums max-md:col-span-2`,
      cellProps: (item) =>
        item.eligibleAt === baseline.nextEligibleAt
          ? { className: "max-md:hidden" }
          : {},
      cell: (item) =>
        item.eligibleAt !== baseline.nextEligibleAt ? (
          item.eligibleAt ? (
            <>
              <span className="md:hidden">Earliest opportunity </span>
              {at(item.eligibleAt)}
            </>
          ) : (
            "No time set"
          )
        ) : null,
    },
    {
      id: "action",
      header: <span className="sr-only">Action</span>,
      hidden: !showActions,
      headClassName: "w-24",
      cellClassName:
        "text-right align-top max-md:col-start-2 max-md:row-start-1 max-md:block max-md:p-0",
      cell: (item) =>
        item.canRunNow ? (
          <Button
            variant="outline"
            size="sm"
            disabled={running}
            aria-label={`Run ${item.label} ${item.record?.id ?? item.run?.id ?? "with target selection"} now`}
            onClick={() => onRun(item.id)}
          >
            Run now
          </Button>
        ) : null,
    },
  ];
  return (
    <div className="mt-2">
      {baseline.nextEligibleAt !== group.nextEligibleAt ? (
        <p className="mb-1 text-sm text-muted-foreground">
          {baseline.nextEligibleAt
            ? `Earliest opportunity ${at(baseline.nextEligibleAt)}`
            : "No time set"}
        </p>
      ) : null}
      <StaticTable
        aria-label={`${baseline.label} targets`}
        rows={items}
        rowKey={(item) => item.id}
        columns={columns}
        containerClassName="overflow-visible"
        className={STACKED_TABLE}
        rowClassName={() =>
          "max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-2"
        }
        emptyMessage="No remaining items"
      />
      {hasAnotherPage ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-muted-foreground tabular-nums">
            Page {cursors.length + 1}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={cursors.length === 0 || query.isFetching}
              onClick={() => setCursors(cursors.slice(0, -1))}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!nextCursor || query.isFetching}
              onClick={() => nextCursor && setCursors([...cursors, nextCursor])}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A group's targets: distinct sampled records, then what the samples leave out. */
function GroupTargets({
  group,
  running,
  onRun,
}: {
  group: WorkGroup;
  running: boolean;
  onRun: (itemId: string) => void;
}) {
  const seen = new Set<string>();
  const samples = group.samples.flatMap((sample) => {
    const records = targetRecords(sample).filter((record) => {
      const key = `${record.entity}:${record.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return records.length || sample.canRunNow ? [{ sample, records }] : [];
  });
  const more = group.count - group.samples.length - group.unknownTargetCount;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {samples.map(({ sample, records }) => (
        <span
          key={sample.itemId}
          className="flex max-w-full min-w-0 flex-wrap items-center gap-2"
        >
          {records.map((record) => (
            <Target key={`${record.entity}:${record.id}`} record={record} />
          ))}
          {sample.canRunNow ? (
            <Button
              variant="outline"
              size="sm"
              disabled={running}
              onClick={() => onRun(sample.itemId)}
            >
              Run now
            </Button>
          ) : null}
        </span>
      ))}
      {more > 0 ? (
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          +{formatCount(more)}
        </span>
      ) : null}
      {group.unknownTargetCount ? (
        <span className="text-muted-foreground">
          {countLabel(group.unknownTargetCount, "target", { formatted: true })}{" "}
          selected when work starts
        </span>
      ) : null}
      {group.canRunNowCount ? (
        <span className="text-muted-foreground">
          {formatCount(group.canRunNowCount)} can run now
        </span>
      ) : null}
    </div>
  );
}

/** Background work → Queue: open work by state, its waits, and Run now. */
export function BackgroundWorkPage() {
  const [filter, setFilter] = useState<BackgroundWorkFilter | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);
  const query = useQuery({
    ...machinery.backgroundWork.queryOptions({}),
    staleTime: Infinity,
    refetchInterval: (read) =>
      workIsLive(read.state.data) ? LIVE_REFRESH_MS : false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: "always",
  });
  const run = useMutation(
    machinery.runNow.mutationOptions({
      onSuccess: () => query.refetch(),
    }),
  );
  const now = useDisplayNow();
  const data = query.data;
  const live = workIsLive(data);
  const groups =
    data?.groups.filter((group) => workGroupMatchesFilter(group, filter)) ?? [];
  const matchingCount = groups.reduce((count, group) => count + group.count, 0);
  const age =
    data && now
      ? Math.max(0, Math.floor((now - Date.parse(data.observedAt)) / 60_000))
      : 0;
  const toggleGroup = (id: string) =>
    setExpandedGroups(
      expandedGroups.includes(id)
        ? expandedGroups.filter((expanded) => expanded !== id)
        : [...expandedGroups, id],
    );
  const groupColumns: StaticTableColumn<WorkGroup>[] = [
    {
      id: "work",
      header: "Work",
      rowHeader: true,
      cellClassName: `${CELL} h-auto py-1.5 text-sm text-foreground`,
      cell: (group) => group.label,
    },
    {
      id: "items",
      header: "Items",
      headClassName: "text-right",
      cellClassName: `${CELL} text-right font-mono tabular-nums`,
      cell: (group) => formatCount(group.count),
    },
    {
      id: "reason",
      header: "Reason",
      cellClassName: `${CELL} max-md:col-span-2`,
      cell: (group) => (
        <span className="inline-flex flex-wrap items-center gap-x-2">
          {group.reason}
          {group.reason === AGENT_AUTHORIZATION_WAIT ? (
            <AuthorizeAgentLink />
          ) : null}
        </span>
      ),
    },
    {
      id: "next",
      header: "Next opportunity",
      cellClassName: `${CELL} text-muted-foreground tabular-nums md:whitespace-nowrap max-md:col-span-2`,
      cellProps: (group) =>
        group.nextEligibleAt ? {} : { className: "max-md:hidden" },
      cell: (group) =>
        group.nextEligibleAt ? (
          <>
            <span className="md:hidden">Next opportunity </span>
            {at(group.nextEligibleAt)}
          </>
        ) : (
          "—"
        ),
    },
    {
      id: "targets",
      header: "Targets",
      cellClassName: `${CELL} max-md:col-span-2`,
      cell: (group) => (
        <GroupTargets
          group={group}
          running={run.isPending}
          onRun={(itemId) => run.mutate({ itemId })}
        />
      ),
    },
    {
      id: "actions",
      header: <span className="sr-only">Actions</span>,
      cellClassName: `${CELL} text-right max-md:col-span-2`,
      cell: (group) => (
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={expandedGroups.includes(group.id)}
          onClick={() => toggleGroup(group.id)}
        >
          {expandedGroups.includes(group.id) ? "Hide items" : "View items"}
        </Button>
      ),
    },
  ];
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {data ? (
          <span className="text-xs text-muted-foreground">
            Observed {age === 0 ? "just now" : `${age} min ago`}
            {live && !query.isError ? " · updating while work runs" : null}
          </span>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {query.isFetching ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      {query.isError ? (
        <QueryError query={query} title="background work" />
      ) : null}
      {!data && query.isPending ? (
        <output>Reading background work…</output>
      ) : null}
      {data ? (
        <>
          <Section headingAs="h2" title="Queue">
            <p>
              Automatic work starts between 7 AM and 11 PM Pacific. Started work
              can finish at any hour.
            </p>
            <p className="text-muted-foreground">
              Claimed means a live worker lease. This snapshot contains open
              work; finished Runs appear in{" "}
              <Link to="/system/runs" className="underline">
                Runs
              </Link>
              .
            </p>
            <p className="text-muted-foreground">
              Failed Runs and provider blocks appear in{" "}
              <Link to="/system/background" className="underline">
                Stuck items
              </Link>
              .
            </p>
          </Section>
          {data.drain && data.drain.phase !== "idle" ? (
            <DrainProgress drain={data.drain} />
          ) : null}
          {data.imagesWaitingForDevice ? (
            <Section headingAs="h2" title="Evidence waits">
              <p>
                {countLabel(data.imagesWaitingForDevice, "image", {
                  formatted: true,
                })}{" "}
                waiting for an Apple device
              </p>
            </Section>
          ) : null}
          {run.isSuccess ? (
            <output>
              {run.data.started
                ? "Selected work started."
                : "Work changed before it could start. Review the latest overview."}
            </output>
          ) : null}
          {run.isError ? (
            <ActionFailureNotice
              title="Couldn't start work"
              error={run.error}
            />
          ) : null}
          {data.count === undefined ? (
            <output>
              Background Work counts are temporarily unavailable. Refresh to try
              again.
            </output>
          ) : data.count === 0 ? (
            <p>
              {data.partialReason || query.isError
                ? "The available checks found no pending work."
                : "No background work is pending."}
            </p>
          ) : (
            <>
              <BackgroundWorkSummary
                groups={data.groups}
                total={data.count}
                partial={Boolean(data.partialReason)}
                filter={filter}
                onFilterChange={setFilter}
              />
              {filter ? (
                <p className="text-muted-foreground">
                  {formatCount(matchingCount)} matching items in{" "}
                  {countLabel(groups.length, "group", { formatted: true })}
                </p>
              ) : null}
              {STATES.map((state) => {
                const stateGroups = groups.filter(
                  (group) => group.state === state,
                );
                const count = stateGroups.reduce(
                  (total, group) => total + group.count,
                  0,
                );
                return stateGroups.length ? (
                  <Section
                    key={state}
                    headingAs="h2"
                    title={STATE_LABELS[state]}
                    count={formatCount(count)}
                  >
                    <StaticTable
                      rows={stateGroups}
                      rowKey={(group) => group.id}
                      columns={groupColumns}
                      containerClassName="overflow-visible"
                      className={STACKED_TABLE}
                      rowClassName={() => STACKED_ROW}
                      rowDetail={(group) =>
                        expandedGroups.includes(group.id) ? (
                          <GroupItems
                            group={group}
                            observedAt={data.observedAt}
                            running={run.isPending}
                            onRun={(itemId) => run.mutate({ itemId })}
                          />
                        ) : null
                      }
                    />
                  </Section>
                ) : null;
              })}
              <p className="text-muted-foreground">
                Times are Pacific.{" "}
                <Link
                  to="/system/background"
                  className="text-link hover:underline"
                >
                  Open stuck items
                </Link>
              </p>
            </>
          )}
          {data.count !== undefined && data.partialReason ? (
            <p className="text-xs text-muted-foreground">
              Background work counts are partial.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
