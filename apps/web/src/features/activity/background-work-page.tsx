import { entityRoster } from "@cubby/schemas/entity-roster";
import type { BackgroundWork } from "@cubby/schemas/kernel/background-work";
import { editWorkScheduleSchema } from "@cubby/schemas/kernel/work-windows";
import { countLabel } from "@cubby/shared/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatInstant } from "~/lib/date-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-table/static-table";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { NumberInput } from "~/ui/forms/number-input";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Section } from "~/ui/layout/section";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";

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
  return (
    <EntityRefLink
      {...record}
      className={className}
      name={`${entityRoster[record.entity].singular} ${record.id}`}
    />
  );
}

function GroupItems({
  group,
  onRun,
  running,
}: {
  group: WorkGroup;
  onRun: (id: string) => void;
  running: boolean;
}) {
  const [offset, setOffset] = useState(0);
  const query = useQuery({
    ...machinery.backgroundWork.queryOptions({
      groupKey: group.id,
      limit: PAGE_SIZE,
      offset,
    }),
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (query.isError)
    return (
      <ErrorDisplay
        title="work items"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  if (!query.data) return <output>Reading work items…</output>;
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
  const hasAnotherPage = offset > 0 || offset + items.length < query.data.count;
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
            "No scheduled opportunity"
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
            : "No scheduled opportunity"}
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
            {query.data.count
              ? `${offset + 1}–${offset + query.data.items.length} of ${query.data.count}`
              : "No remaining items"}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={offset === 0 || query.isFetching}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={
                offset + PAGE_SIZE >= query.data.count || query.isFetching
              }
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ScheduleEditor({
  schedule,
  onSaved,
  onReload,
}: {
  schedule: BackgroundWork["schedule"];
  onSaved: () => void;
  onReload: () => void;
}) {
  const queryClient = useQueryClient();
  const [draftVersion, setDraftVersion] = useState(schedule.version);
  const staleDraft = draftVersion !== schedule.version;
  const [windows, setWindows] = useState(
    schedule.windows.map((window) => ({
      ...window,
      editorId: crypto.randomUUID(),
    })),
  );
  const [validationError, setValidationError] = useState<Error | null>(null);
  const save = useMutation(
    machinery.updateWorkSchedule.mutationOptions({
      onError: onReload,
      onSuccess: (saved) => {
        queryClient.setQueryData(machinery.workSchedule.queryKey({}), saved);
        onSaved();
      },
    }),
  );
  return (
    <form
      className="mt-3 flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = editWorkScheduleSchema.safeParse({
          expectedVersion: draftVersion,
          windows: windows.map(({ editorId: _editorId, ...window }) => window),
        });
        setValidationError(parsed.success ? null : parsed.error);
        if (parsed.success && !staleDraft) save.mutate(parsed.data);
      }}
    >
      <p className="text-sm text-muted-foreground">
        Daily windows use Pacific time, including daylight saving time. Daily
        maintenance includes scheduled upkeep and backfill.
      </p>
      {windows.map((window, index) => (
        <div key={window.editorId} className="flex flex-wrap items-end gap-3">
          <label
            htmlFor={`window-time-${window.editorId}`}
            className="flex flex-col gap-1"
          >
            Start time
            <Input
              id={`window-time-${window.editorId}`}
              type="time"
              required
              value={`${String(window.startHour).padStart(2, "0")}:${String(window.startMinute).padStart(2, "0")}`}
              onChange={(event) => {
                const [startHour, startMinute] = event.target.value
                  .split(":")
                  .map(Number);
                if (startHour !== undefined && startMinute !== undefined)
                  setWindows(
                    windows.map((entry, position) =>
                      position === index
                        ? { ...entry, startHour, startMinute }
                        : entry,
                    ),
                  );
              }}
            />
          </label>
          <label
            htmlFor={`window-duration-${window.editorId}`}
            className="flex w-28 flex-col gap-1"
          >
            Minutes
            <NumberInput
              id={`window-duration-${window.editorId}`}
              min={2}
              max={1440}
              step={1}
              inputMode="numeric"
              required
              value={window.durationMinutes}
              onValueChange={(value) =>
                setWindows(
                  windows.map((entry, position) =>
                    position === index
                      ? {
                          ...entry,
                          durationMinutes: value ?? Number.NaN,
                        }
                      : entry,
                  ),
                )
              }
            />
          </label>
          <label className="flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              checked={window.opens.includes("maintenance.daily")}
              onChange={(event) =>
                setWindows(
                  windows.map((entry, position) =>
                    position === index
                      ? {
                          ...entry,
                          opens: event.target.checked
                            ? [...entry.opens, "maintenance.daily"]
                            : entry.opens.filter(
                                (value) => value !== "maintenance.daily",
                              ),
                        }
                      : entry,
                  ),
                )
              }
            />
            Daily maintenance
          </label>
          <label className="flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              checked={window.opens.includes("mail.new")}
              onChange={(event) =>
                setWindows(
                  windows.map((entry, position) =>
                    position === index
                      ? {
                          ...entry,
                          opens: event.target.checked
                            ? [...entry.opens, "mail.new"]
                            : entry.opens.filter(
                                (value) => value !== "mail.new",
                              ),
                        }
                      : entry,
                  ),
                )
              }
            />
            Check new mail
          </label>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={windows.length === 1}
            onClick={() =>
              setWindows(windows.filter((_, position) => position !== index))
            }
          >
            Remove window
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={windows.length >= 48}
          onClick={() =>
            setWindows([
              ...windows,
              {
                editorId: crypto.randomUUID(),
                startHour: 12,
                startMinute: 0,
                durationMinutes: 30,
                opens: ["mail.new"],
              },
            ])
          }
        >
          Add window
        </Button>
      </div>
      {validationError ? (
        <ErrorDisplay title="schedule" error={validationError} live="alert" />
      ) : null}
      {save.isError ? (
        <ErrorDisplay
          title="saving schedule"
          error={save.error}
          live="alert"
          onRetry={onReload}
        />
      ) : null}
      {staleDraft ? (
        <div className="flex flex-wrap items-center gap-3">
          <output>
            <span>
              Another member saved a newer schedule. Your draft is preserved.
              Load the saved settings before editing again.
            </span>
          </output>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setWindows(
                schedule.windows.map((window) => ({
                  ...window,
                  editorId: crypto.randomUUID(),
                })),
              );
              setDraftVersion(schedule.version);
              setValidationError(null);
              save.reset();
            }}
          >
            Load saved settings
          </Button>
        </div>
      ) : null}
      <div>
        <Button type="submit" size="sm" disabled={save.isPending || staleDraft}>
          {save.isPending ? "Saving…" : "Save schedule"}
        </Button>
      </div>
    </form>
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
        <span key={sample.itemId} className="flex flex-wrap items-center gap-2">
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
          +{more.toLocaleString()}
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
          {group.canRunNowCount.toLocaleString()} can run now
        </span>
      ) : null}
    </div>
  );
}

export function BackgroundWorkPage() {
  const [filter, setFilter] = useState<BackgroundWorkFilter | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);
  const [editingSchedule, setEditingSchedule] = useState(false);
  const query = useQuery({
    ...machinery.backgroundWork.queryOptions({ limit: PAGE_SIZE }),
    staleTime: Infinity,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: "always",
  });
  const [runResult, setRunResult] = useState<string | null>(null);
  const run = useMutation(
    machinery.runNow.mutationOptions({
      onSuccess: (result) => {
        setRunResult(
          result.started
            ? "Selected work started."
            : "Work changed before it could start. The overview has been refreshed.",
        );
        void query.refetch();
      },
    }),
  );
  const now = useDisplayNow();
  const data = query.data;
  const groups =
    data?.groups.filter((group) => workGroupMatchesFilter(group, filter)) ?? [];
  const matchingCount = groups.reduce((count, group) => count + group.count, 0);
  const nextMinutes =
    data?.nextRelevantAt && now
      ? Math.max(0, Math.ceil((Date.parse(data.nextRelevantAt) - now) / 60_000))
      : null;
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
      cell: (group) => group.count.toLocaleString(),
    },
    {
      id: "reason",
      header: "Reason",
      cellClassName: `${CELL} max-md:col-span-2`,
      cell: (group) => group.reason,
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
    <Page
      variant="list"
      title="Background Work"
      layout="full"
      bodyGutter="standard"
      actions={
        <>
          {data ? (
            <span className="text-sm text-muted-foreground">
              Observed {age === 0 ? "just now" : `${age} min ago`}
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
        </>
      }
    >
      <div className="flex flex-col gap-6">
        {query.isError ? (
          <ErrorDisplay
            title="background work"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {!data && query.isPending ? (
          <output>Reading background work…</output>
        ) : null}
        {data ? (
          <>
            <Section headingAs="h2" title="Schedule">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
                <ul className="flex flex-wrap gap-x-6 gap-y-1">
                  {data.schedule.windows.map((window) => (
                    <li
                      key={`${window.startHour}:${window.startMinute}`}
                      className="tabular-nums"
                    >
                      {window.startHour % 12 || 12}:
                      {String(window.startMinute).padStart(2, "0")}{" "}
                      {window.startHour < 12 ? "a.m." : "p.m."} Pacific ·{" "}
                      {window.durationMinutes} minutes
                      {window.opens.includes("maintenance.daily")
                        ? " · Daily maintenance"
                        : ""}
                    </li>
                  ))}
                </ul>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setEditingSchedule(!editingSchedule)}
                >
                  {editingSchedule ? "Cancel editing" : "Edit schedule"}
                </Button>
              </div>
              {editingSchedule ? (
                <ScheduleEditor
                  schedule={data.schedule}
                  onReload={() => void query.refetch()}
                  onSaved={() => {
                    setEditingSchedule(false);
                    void query.refetch();
                  }}
                />
              ) : null}
              <p className="font-medium">
                {data.schedule.current
                  ? `Window open until ${at(data.schedule.current.end)} Pacific`
                  : `Next window ${at(data.schedule.next.start)} Pacific`}
                {nextMinutes !== null ? (
                  <span className="font-normal text-muted-foreground">
                    {" · "}Next eligibility change{" "}
                    {nextMinutes === 0
                      ? "now"
                      : `in ${Math.floor(nextMinutes / 60) ? `${Math.floor(nextMinutes / 60)} hr ` : ""}${nextMinutes % 60} min`}
                  </span>
                ) : null}
              </p>
              <p className="text-muted-foreground">
                Manual work and time-sensitive deliveries run when needed.
                Eligibility gives the earliest opportunity to start.
              </p>
              <p className="text-muted-foreground">
                Claimed means a live worker lease. This snapshot contains open
                work; completed Runs appear in{" "}
                <Link to="/work/history" className="underline">
                  History
                </Link>
                .
              </p>
              <p className="text-muted-foreground">
                Member-session research is listed in{" "}
                <Link
                  to="/work/queue"
                  search={{ view: "agent" }}
                  className="underline"
                >
                  Agent work
                </Link>
                , separate from this background snapshot.
              </p>
            </Section>
            {runResult ? <output>{runResult}</output> : null}
            {run.isError ? (
              <ErrorDisplay
                title="starting work"
                error={run.error}
                live="alert"
                onRetry={() => void query.refetch()}
              />
            ) : null}
            {data.count === 0 ? (
              <p>No background work is pending.</p>
            ) : (
              <>
                <BackgroundWorkSummary
                  groups={data.groups}
                  total={data.count}
                  filter={filter}
                  onFilterChange={setFilter}
                />
                {filter ? (
                  <p className="text-muted-foreground">
                    {matchingCount.toLocaleString()} matching items in{" "}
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
                      count={count.toLocaleString()}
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
                              key={data.observedAt}
                              group={group}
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
                  <Link to="/work" className="text-link hover:underline">
                    Open Work diagnostics
                  </Link>
                </p>
              </>
            )}
          </>
        ) : null}
      </div>
    </Page>
  );
}
