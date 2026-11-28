import { entityRoster } from "@cubby/schemas/entity-roster";
import type { BackgroundWork } from "@cubby/schemas/kernel/background-work";
import { editWorkScheduleSchema } from "@cubby/schemas/kernel/work-windows";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import {
  BackgroundWorkSummary,
  workGroupMatchesFilter,
  type BackgroundWorkFilter,
} from "./background-work-summary";

const PAGE_SIZE = 50;
const STATES = ["active", "eligible", "waiting"] as const;
const STATE_LABELS = {
  active: "Active",
  eligible: "Eligible",
  waiting: "Waiting",
};
const time = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Los_Angeles",
});
const at = (value: string) => time.format(new Date(value));

type WorkRecord = NonNullable<BackgroundWork["items"][number]["record"]>;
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
  group: BackgroundWork["groups"][number];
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
  return (
    <div className="mt-2">
      {baseline.nextEligibleAt !== group.nextEligibleAt ? (
        <p className="mb-1 text-xs text-muted-foreground">
          {baseline.nextEligibleAt
            ? `Earliest opportunity ${at(baseline.nextEligibleAt)} Pacific`
            : "No scheduled opportunity"}
        </p>
      ) : null}
      {items.length === 0 ? <p>No remaining items</p> : null}
      <Table
        aria-label={`${baseline.label} targets`}
        containerClassName="overflow-visible"
        className="max-md:block max-md:text-sm"
      >
        <TableHeader className="max-md:sr-only">
          <TableRow>
            <TableHead>Target</TableHead>
            {showDetails ? <TableHead>Different details</TableHead> : null}
            {showTiming ? <TableHead>Different opportunity</TableHead> : null}
            {showActions ? (
              <TableHead className="w-24">
                <span className="sr-only">Action</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody className="max-md:block">
          {items.map((item) => (
            <TableRow
              key={item.id}
              className="max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-2"
            >
              <TableCell className="py-0.5 whitespace-normal max-md:flex max-md:items-center">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {item.record ? (
                    <Target record={item.record} className="max-md:min-h-11" />
                  ) : null}
                  {item.run ? (
                    <Target record={item.run} className="max-md:min-h-11" />
                  ) : null}
                  {!item.record && !item.run ? (
                    <span className="text-muted-foreground">
                      Target selected when work starts
                    </span>
                  ) : null}
                </div>
              </TableCell>
              {showDetails ? (
                <TableCell
                  className={`py-0.5 whitespace-normal max-md:col-span-2 max-md:block ${item.label === baseline.label && item.state === baseline.state && item.reason === baseline.reason ? "max-md:hidden" : ""}`}
                >
                  {item.label !== baseline.label ? (
                    <span className="mr-2 font-medium">{item.label}</span>
                  ) : null}
                  {item.state !== baseline.state ? (
                    <span className="mr-2">{STATE_LABELS[item.state]}</span>
                  ) : null}
                  {item.reason !== baseline.reason ? item.reason : null}
                </TableCell>
              ) : null}
              {showTiming ? (
                <TableCell
                  className={`py-0.5 whitespace-normal text-muted-foreground max-md:col-span-2 max-md:block ${item.eligibleAt === baseline.nextEligibleAt ? "max-md:hidden" : ""}`}
                >
                  {item.eligibleAt !== baseline.nextEligibleAt ? (
                    item.eligibleAt ? (
                      <>
                        <span className="md:hidden">Earliest opportunity </span>
                        {at(item.eligibleAt)} Pacific
                      </>
                    ) : (
                      "No scheduled opportunity"
                    )
                  ) : null}
                </TableCell>
              ) : null}
              {showActions ? (
                <TableCell className="py-0.5 text-right max-md:col-start-2 max-md:row-start-1 max-md:block">
                  {item.canRunNow ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={running}
                      aria-label={`Run ${item.label} ${item.record?.id ?? item.run?.id ?? "with target selection"} now`}
                      onClick={() => onRun(item.id)}
                    >
                      Run now
                    </Button>
                  ) : null}
                </TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {hasAnotherPage ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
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
      <p className="text-xs text-muted-foreground">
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
            <Input
              id={`window-duration-${window.editorId}`}
              type="number"
              min={2}
              max={1440}
              required
              value={window.durationMinutes}
              onChange={(event) =>
                setWindows(
                  windows.map((entry, position) =>
                    position === index
                      ? {
                          ...entry,
                          durationMinutes: event.target.valueAsNumber,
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
        <ErrorDisplay title="schedule" error={validationError} />
      ) : null}
      {save.isError ? (
        <ErrorDisplay
          title="saving schedule"
          error={save.error}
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
  return (
    <Page
      variant="list"
      title="Background Work"
      layout="full"
      bodyGutter="standard"
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/activity" className="text-link hover:underline">
            Work
          </Link>
          <div className="flex items-center gap-3">
            {data ? (
              <span className="text-xs text-muted-foreground">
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
          </div>
        </div>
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
            <section
              aria-labelledby="background-schedule"
              className="border-b border-border pb-4"
            >
              <div className="flex items-center justify-between gap-3">
                <h2 id="background-schedule" className="text-lg font-semibold">
                  Schedule
                </h2>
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
              <ul className="mt-1 flex flex-wrap gap-x-6 gap-y-1">
                {data.schedule.windows.map((window) => (
                  <li key={`${window.startHour}:${window.startMinute}`}>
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
              <p className="mt-2 font-medium">
                {data.schedule.current
                  ? `Window open until ${at(data.schedule.current.end)} Pacific`
                  : `Next window ${at(data.schedule.next.start)} Pacific`}
              </p>
              {nextMinutes !== null ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  Next eligibility change{" "}
                  {nextMinutes === 0
                    ? "now"
                    : `in ${Math.floor(nextMinutes / 60) ? `${Math.floor(nextMinutes / 60)} hr ` : ""}${nextMinutes % 60} min`}
                </p>
              ) : null}
              <p className="mt-1 text-xs text-muted-foreground">
                Manual work and time-sensitive deliveries run when needed.
                Eligibility gives the earliest opportunity to start.
              </p>
            </section>
            {runResult ? <output>{runResult}</output> : null}
            {run.isError ? (
              <ErrorDisplay
                title="starting work"
                error={run.error}
                onRetry={() => void query.refetch()}
              />
            ) : null}
            {data.count === 0 ? (
              <p>No background work is pending.</p>
            ) : (
              <>
                <p className="text-muted-foreground">
                  {data.count.toLocaleString()} pending items in snapshot
                </p>
                <BackgroundWorkSummary
                  groups={data.groups}
                  filter={filter}
                  onFilterChange={setFilter}
                />
                {filter ? (
                  <p className="text-muted-foreground">
                    {matchingCount.toLocaleString()} matching items in{" "}
                    {groups.length.toLocaleString()}{" "}
                    {groups.length === 1 ? "group" : "groups"}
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
                    <section
                      key={state}
                      aria-labelledby={`background-${state}`}
                    >
                      <h2
                        id={`background-${state}`}
                        className="mb-2 text-lg font-semibold"
                      >
                        {STATE_LABELS[state]}{" "}
                        <span className="text-sm font-normal text-muted-foreground tabular-nums">
                          {count.toLocaleString()}
                        </span>
                      </h2>
                      <Table
                        containerClassName="overflow-visible"
                        className="max-md:block max-md:text-sm"
                      >
                        <TableHeader className="max-md:sr-only">
                          <TableRow>
                            <TableHead className="w-[18%]">Work</TableHead>
                            <TableHead className="w-20 text-right">
                              Items
                            </TableHead>
                            <TableHead className="w-[25%]">Reason</TableHead>
                            <TableHead className="w-44">
                              Next opportunity
                            </TableHead>
                            <TableHead>Targets</TableHead>
                            <TableHead className="w-24">
                              <span className="sr-only">Actions</span>
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody className="max-md:block">
                          {stateGroups.map((group) => (
                            <Fragment key={group.id}>
                              <TableRow className="max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1 max-md:py-2">
                                <TableCell className="whitespace-normal max-md:block max-md:p-0">
                                  <span className="font-medium">
                                    {group.label}
                                  </span>
                                </TableCell>
                                <TableCell className="text-right max-md:block max-md:p-0">
                                  {group.count.toLocaleString()}
                                </TableCell>
                                <TableCell className="whitespace-normal max-md:col-span-2 max-md:block max-md:p-0">
                                  {group.reason}
                                </TableCell>
                                <TableCell
                                  className={`whitespace-normal text-muted-foreground max-md:col-span-2 max-md:block max-md:p-0 ${group.nextEligibleAt ? "" : "max-md:hidden"}`}
                                >
                                  {group.nextEligibleAt ? (
                                    <>
                                      <span className="md:hidden">
                                        Next opportunity{" "}
                                      </span>
                                      {at(group.nextEligibleAt)}
                                      <span className="sr-only"> Pacific</span>
                                    </>
                                  ) : (
                                    "—"
                                  )}
                                </TableCell>
                                <TableCell className="whitespace-normal max-md:col-span-2 max-md:block max-md:p-0">
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                    {group.samples.map((sample) => (
                                      <div
                                        key={sample.itemId}
                                        className="flex flex-wrap items-center gap-2"
                                      >
                                        {sample.record ? (
                                          <Target record={sample.record} />
                                        ) : null}
                                        {sample.run ? (
                                          <Target record={sample.run} />
                                        ) : null}
                                        {sample.canRunNow ? (
                                          <Button
                                            variant="outline"
                                            size="sm"
                                            disabled={run.isPending}
                                            onClick={() =>
                                              run.mutate({
                                                itemId: sample.itemId,
                                              })
                                            }
                                          >
                                            Run now
                                          </Button>
                                        ) : null}
                                      </div>
                                    ))}
                                    {group.unknownTargetCount ? (
                                      <span className="text-muted-foreground">
                                        {group.unknownTargetCount.toLocaleString()}{" "}
                                        targets selected when work starts
                                      </span>
                                    ) : null}
                                    {group.canRunNowCount ? (
                                      <span className="text-muted-foreground">
                                        {group.canRunNowCount.toLocaleString()}{" "}
                                        can run now
                                      </span>
                                    ) : null}
                                  </div>
                                </TableCell>
                                <TableCell className="text-right max-md:col-span-2 max-md:block max-md:p-0">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    aria-expanded={expandedGroups.includes(
                                      group.id,
                                    )}
                                    onClick={() =>
                                      setExpandedGroups(
                                        expandedGroups.includes(group.id)
                                          ? expandedGroups.filter(
                                              (id) => id !== group.id,
                                            )
                                          : [...expandedGroups, group.id],
                                      )
                                    }
                                  >
                                    {expandedGroups.includes(group.id)
                                      ? "Hide items"
                                      : "View items"}
                                  </Button>
                                </TableCell>
                              </TableRow>
                              {expandedGroups.includes(group.id) ? (
                                <TableRow className="hover:bg-transparent max-md:block">
                                  <TableCell
                                    colSpan={6}
                                    className="whitespace-normal max-md:block max-md:p-0"
                                  >
                                    <GroupItems
                                      key={data.observedAt}
                                      group={group}
                                      running={run.isPending}
                                      onRun={(itemId) => run.mutate({ itemId })}
                                    />
                                  </TableCell>
                                </TableRow>
                              ) : null}
                            </Fragment>
                          ))}
                        </TableBody>
                      </Table>
                      <p className="mt-2 text-xs text-muted-foreground">
                        Times are Pacific.{" "}
                        <Link
                          to="/activity"
                          className="text-link hover:underline"
                        >
                          Open Work diagnostics
                        </Link>
                      </p>
                    </section>
                  ) : null;
                })}
              </>
            )}
          </>
        ) : null}
      </div>
    </Page>
  );
}
