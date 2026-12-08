import type {
  SchedulerAskQueue,
  SchedulerGateLane,
  SchedulerLaneSummary,
  SchedulerPassQueue,
  SchedulerStatus,
} from "@cubby/schemas/kernel/scheduler-status";
import { countLabel } from "@cubby/shared/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";

import { Page } from "~/entity/page/page";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Pill } from "~/ui/primitives/pill";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Grid } from "~/ui/surfaces/grid";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

export const schedulerStatusQueryOptions = () =>
  machinery.schedulerStatus.queryOptions({});

type QueueTab = "asks" | "scopes" | "passes" | "recent";

const QUEUE_TABS = [
  { value: "asks", label: "Asks" },
  { value: "scopes", label: "Scopes" },
  { value: "passes", label: "Passes" },
  { value: "recent", label: "Recent" },
] as const satisfies readonly { value: QueueTab; label: string }[];

const LANE_META = {
  money: {
    label: "Money",
    scope: "Banking, purchases, statements",
    barClass: "bg-chart-1",
    dotClass: "bg-chart-1",
  },
  catalog: {
    label: "Catalog",
    scope: "Fields, search, embeddings",
    barClass: "bg-chart-2",
    dotClass: "bg-chart-2",
  },
  mail: {
    label: "Mail",
    scope: "Mailbox triage and email state",
    barClass: "bg-chart-3",
    dotClass: "bg-chart-3",
  },
  media: {
    label: "Media",
    scope: "Image processing and photo pipeline",
    barClass: "bg-chart-4",
    dotClass: "bg-chart-4",
  },
} as const satisfies Record<
  SchedulerGateLane,
  { label: string; scope: string; barClass: string; dotClass: string }
>;

const SHARE_BAR_PALETTE = [
  "bg-chart-1",
  "bg-chart-2",
  "bg-chart-3",
  "bg-chart-4",
  "bg-chart-5",
] as const;

const NUM = "font-mono tabular-nums text-right whitespace-nowrap";
const NUM_HEAD = "text-right";
const POLL_MS = 10_000;

function laneTotal(lane: SchedulerLaneSummary) {
  return (
    lane.scopesReadyImmediate +
    lane.scopesReadyRoutine +
    lane.scopesClaimed +
    lane.asksReadyImmediate +
    lane.asksReadyRoutine +
    lane.asksClaimed +
    lane.passesRunning +
    lane.passesDue +
    lane.driftsPending
  );
}

function laneImmediate(lane: SchedulerLaneSummary) {
  return (
    lane.scopesReadyImmediate +
    lane.asksReadyImmediate +
    lane.passesRunning +
    lane.scopesClaimed +
    lane.asksClaimed
  );
}

function laneStatus(lane: SchedulerLaneSummary) {
  if (lane.passesFailed > 0) {
    return {
      option: { label: "Failed pass", stage: "stuck" as const },
      phase: "needs" as const,
    };
  }
  const pending = laneTotal(lane);
  if (pending >= 500) {
    return {
      option: { label: "Backlog", stage: "working" as const },
      phase: "active" as const,
    };
  }
  if (pending > 0) {
    return {
      option: { label: "Active", stage: "working" as const },
      phase: "active" as const,
    };
  }
  if (lane.scopesWaiting + lane.passesWaiting > 0) {
    return {
      option: { label: "Waiting", stage: "waiting" as const },
      phase: "active" as const,
    };
  }
  return {
    option: { label: "Clear", stage: "done" as const },
    phase: "finished" as const,
  };
}

function LaneTag({ lane }: { lane: SchedulerGateLane }) {
  const meta = LANE_META[lane];
  return (
    <Pill className="gap-1.5 border-border bg-card text-foreground">
      <span
        aria-hidden
        className={cn("inline-block size-1.5 rounded-full", meta.dotClass)}
      />
      {meta.label}
    </Pill>
  );
}

function relativeTime(iso: string | null, now: number) {
  if (!iso) return <span className="text-muted-foreground">—</span>;
  return (
    <span title={formatInstant(iso, "dateShortTime")}>
      {formatCompactRelative(iso, now)}
    </span>
  );
}

function FairShareBar({
  title,
  capacity,
  segments,
  occupied = 0,
}: {
  title: string;
  capacity: number;
  occupied?: number;
  segments: readonly { key: string; label: string; slots: number }[];
}) {
  const allocated = segments.reduce((sum, seg) => sum + seg.slots, 0);
  if (allocated === 0 && occupied === 0) return null;
  const idle = Math.max(0, capacity - occupied - allocated);
  return (
    <Panel tone="muted" className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{title}</span>
        <span className="font-mono text-muted-foreground tabular-nums">
          {occupied > 0 ? `${occupied} running · ` : ""}
          {allocated} / {capacity} slots allocated
        </span>
      </div>
      <div
        className="flex h-2.5 w-full overflow-hidden rounded-xs bg-border/60"
        aria-label={`${title}: ${segments.map((s) => `${s.label} ${s.slots}`).join(", ")}`}
      >
        {occupied > 0 ? (
          <div
            style={{ width: `${(occupied / capacity) * 100}%` }}
            className="bg-foreground/70"
            title={`Running: ${occupied}`}
          />
        ) : null}
        {segments.map((seg, index) => (
          <div
            key={seg.key}
            style={{ width: `${(seg.slots / capacity) * 100}%` }}
            className={cn(
              SHARE_BAR_PALETTE[index % SHARE_BAR_PALETTE.length],
              "border-l border-background/60 first:border-l-0",
            )}
            title={`${seg.label}: ${countLabel(seg.slots, "slot")}`}
          />
        ))}
        {idle > 0 ? (
          <div
            style={{ width: `${(idle / capacity) * 100}%` }}
            className="bg-transparent"
          />
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {occupied > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2 rounded-xs bg-foreground/70" />
            Running ({occupied})
          </span>
        ) : null}
        {segments.map((seg, index) => (
          <span key={seg.key} className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                "inline-block size-2 rounded-xs",
                SHARE_BAR_PALETTE[index % SHARE_BAR_PALETTE.length],
              )}
            />
            <span className="text-foreground">{seg.label}</span>
            <span className="font-mono tabular-nums">({seg.slots})</span>
          </span>
        ))}
      </div>
    </Panel>
  );
}

function LaneCards({
  lanes,
  selectedLane,
  onSelectLane,
}: {
  lanes: readonly SchedulerLaneSummary[];
  selectedLane: SchedulerGateLane | null;
  onSelectLane: (lane: SchedulerGateLane | null) => void;
}) {
  return (
    <Section
      headingAs="h2"
      title="Write-gate lanes"
      actions={
        selectedLane ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => onSelectLane(null)}
          >
            Show all lanes
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">
            Independent locks · click a lane to filter
          </span>
        )
      }
    >
      <Grid cols="cards3" gap="md">
        {lanes.map((lane) => {
          const meta = LANE_META[lane.lane];
          const status = laneStatus(lane);
          const total = laneTotal(lane);
          const imm = laneImmediate(lane);
          const immPct = total > 0 ? Math.round((imm / total) * 100) : 0;
          const active = selectedLane === lane.lane;
          return (
            <Panel
              key={lane.lane}
              tone="default"
              render={
                <button
                  type="button"
                  aria-label={`${meta.label} lane`}
                  aria-pressed={active}
                  onClick={() => onSelectLane(active ? null : lane.lane)}
                />
              }
              className={cn(
                "flex w-full flex-col justify-start text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring",
                active && "border-primary ring-1 ring-primary",
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className={cn("size-2 rounded-full", meta.dotClass)}
                    />
                    <span className="font-semibold text-foreground">
                      {meta.label}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {meta.scope}
                  </p>
                </div>
                <StateBadge option={status.option} phase={status.phase} />
              </div>

              <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-border/60 pt-2.5 text-xs">
                <div>
                  <dt className="text-muted-foreground">Scopes</dt>
                  <dd className="mt-0.5 font-mono text-sm font-medium text-foreground tabular-nums">
                    {formatCount(
                      lane.scopesReadyImmediate +
                        lane.scopesReadyRoutine +
                        lane.scopesClaimed,
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Asks</dt>
                  <dd className="mt-0.5 font-mono text-sm font-medium text-foreground tabular-nums">
                    {formatCount(
                      lane.asksReadyImmediate +
                        lane.asksReadyRoutine +
                        lane.asksClaimed,
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Passes</dt>
                  <dd className="mt-0.5 font-mono text-sm font-medium text-foreground tabular-nums">
                    {formatCount(lane.passesRunning + lane.passesDue)}
                  </dd>
                </div>
              </dl>

              {total > 0 ? (
                <div className="mt-2.5 space-y-1">
                  <div className="flex h-1.5 w-full overflow-hidden rounded-xs bg-muted">
                    <div
                      style={{ width: `${immPct}%` }}
                      className={meta.barClass}
                    />
                  </div>
                  <div className="flex justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
                    <span>{formatCount(imm)} immediate/active</span>
                    <span>{formatCount(total - imm)} routine</span>
                  </div>
                </div>
              ) : null}
            </Panel>
          );
        })}
      </Grid>
    </Section>
  );
}

function AsksTable({
  asks,
  askBatchSize,
  showIdle,
  now,
}: {
  asks: readonly SchedulerAskQueue[];
  askBatchSize: number;
  showIdle: boolean;
  now: number;
}) {
  const visible = showIdle
    ? asks
    : asks.filter(
        (a) => a.immediateQueued + a.routineQueued + a.claimed + a.external > 0,
      );
  const shareSegments = asks
    .filter((a) => a.nextBatchSlots > 0)
    .map((a) => ({
      key: a.feature,
      label: a.label,
      slots: a.nextBatchSlots,
    }));

  return (
    <Stack gap="sm">
      <FairShareBar
        title={`Next Ask claim preview (${askBatchSize}-slot WDRR)`}
        capacity={askBatchSize}
        segments={shareSegments}
      />
      <StaticTable
        rows={visible}
        rowKey={(row) => row.feature}
        emptyMessage="No queued or active Asks in this view."
        columns={[
          {
            id: "feature",
            header: "Ask",
            rowHeader: true,
            cell: (row) => (
              <div className="min-w-0">
                <div className="font-medium">{row.label}</div>
                {row.label !== row.feature ? (
                  <div className="font-mono text-xs text-muted-foreground">
                    {row.feature}
                  </div>
                ) : null}
              </div>
            ),
          },
          {
            id: "lane",
            header: "Lane",
            cell: (row) => <LaneTag lane={row.lane} />,
          },
          {
            id: "partition",
            header: "Partition",
            cellClassName: "font-mono text-xs whitespace-nowrap",
            cell: (row) =>
              row.partition ? (
                <span>
                  {row.partition}{" "}
                  <span className="text-muted-foreground">
                    ({row.partitionInFlight}/{row.partitionSlots})
                  </span>
                </span>
              ) : (
                <span className="text-muted-foreground">—</span>
              ),
          },
          {
            id: "weight",
            header: "Weight",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => `×${row.weight}`,
          },
          {
            id: "immediate",
            header: "Immediate",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.immediateQueued),
          },
          {
            id: "routine",
            header: "Routine",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.routineQueued),
          },
          {
            id: "claimed",
            header: "Claimed",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.claimed),
          },
          {
            id: "external",
            header: "External",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.external),
          },
          {
            id: "next",
            header: "Next claim",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.nextBatchSlots > 0 ? (
                <Pill className="border-border bg-card text-foreground">
                  {row.nextBatchSlots}/{askBatchSize}
                </Pill>
              ) : (
                <span className="text-muted-foreground">0</span>
              ),
          },
          {
            id: "oldest",
            header: "Oldest",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => relativeTime(row.oldestQueuedAt, now),
          },
        ]}
      />
    </Stack>
  );
}

function PassesTable({
  passes,
  passesRunning,
  passesCapacity,
  showIdle,
  now,
  onPromote,
  onRetry,
  busyKey,
}: {
  passes: readonly SchedulerPassQueue[];
  passesRunning: number;
  passesCapacity: number;
  showIdle: boolean;
  now: number;
  onPromote: (name: string, key: string) => void;
  onRetry: (name: string, key: string) => void;
  busyKey: string | null;
}) {
  const visible = showIdle
    ? passes
    : passes.filter(
        (p) =>
          p.running + p.dueImmediate + p.dueRoutine + p.waiting + p.failed > 0,
      );
  const shareSegments = passes
    .filter((p) => p.nextTickSlots > 0)
    .map((p) => ({
      key: p.name,
      label: p.name,
      slots: p.nextTickSlots,
    }));

  return (
    <Stack gap="sm">
      <FairShareBar
        title={`Next Durable Object pass tick (${passesCapacity}-slot WDRR)`}
        capacity={passesCapacity}
        occupied={passesRunning}
        segments={shareSegments}
      />
      <StaticTable
        rows={visible}
        rowKey={(row) => row.name}
        emptyMessage="No active or scheduled passes in this view."
        columns={[
          {
            id: "name",
            header: "Pass",
            rowHeader: true,
            cellClassName: "font-mono",
            cell: (row) => (
              <div className="min-w-0">
                <div>{row.name}</div>
                {row.detail ? (
                  <div className="truncate font-sans text-xs font-normal text-muted-foreground">
                    {row.detail}
                  </div>
                ) : null}
              </div>
            ),
          },
          {
            id: "lane",
            header: "Lane",
            cell: (row) => <LaneTag lane={row.lane} />,
          },
          {
            id: "weight",
            header: "Weight",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => `×${row.weight}`,
          },
          {
            id: "running",
            header: "Running",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.running),
          },
          {
            id: "due",
            header: "Due",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.dueImmediate + row.dueRoutine > 0 ? (
                <span>
                  {formatCount(row.dueImmediate)}
                  {row.dueRoutine > 0 ? (
                    <span className="text-muted-foreground">
                      {" "}
                      + {formatCount(row.dueRoutine)}r
                    </span>
                  ) : null}
                </span>
              ) : (
                <span className="text-muted-foreground">0</span>
              ),
          },
          {
            id: "waiting",
            header: "Waiting",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) => formatCount(row.waiting),
          },
          {
            id: "failed",
            header: "Failed",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.failed > 0 ? (
                <span className="text-destructive">
                  {formatCount(row.failed)}
                </span>
              ) : (
                <span className="text-muted-foreground">0</span>
              ),
          },
          {
            id: "next",
            header: "Next tick",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.nextTickSlots > 0 ? (
                <Pill className="border-border bg-card text-foreground">
                  {row.nextTickSlots}/{passesCapacity}
                </Pill>
              ) : (
                <span className="text-muted-foreground">0</span>
              ),
          },
          {
            id: "duration",
            header: "Last run",
            headClassName: NUM_HEAD,
            cellClassName: NUM,
            cell: (row) =>
              row.lastDurationMs !== null ? (
                <span
                  title={
                    row.lastDoneAt
                      ? formatInstant(row.lastDoneAt, "dateShortTime")
                      : undefined
                  }
                >
                  {formatDuration(row.lastDurationMs)}
                  {row.lastDoneAt ? (
                    <span className="text-muted-foreground">
                      {" "}
                      · {formatCompactRelative(row.lastDoneAt, now)}
                    </span>
                  ) : null}
                </span>
              ) : (
                <span className="text-muted-foreground">—</span>
              ),
          },
          {
            id: "action",
            header: "",
            cellClassName: "text-right whitespace-nowrap",
            cell: (row) => {
              const target = row.actionTarget;
              if (!target) return null;
              const targetKey = `${target.name}\u0000${target.key}`;
              const pending = busyKey === targetKey;
              return (
                <div className="flex justify-end gap-1">
                  {target.canPromote ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => onPromote(target.name, target.key)}
                    >
                      Promote
                    </Button>
                  ) : null}
                  {target.canRetry ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => onRetry(target.name, target.key)}
                    >
                      Retry
                    </Button>
                  ) : null}
                </div>
              );
            },
          },
        ]}
      />
    </Stack>
  );
}

function SchedulerBody({
  data,
  now,
  onPromote,
  onRetry,
  busyKey,
}: {
  data: SchedulerStatus;
  now: number;
  onPromote: (name: string, key: string) => void;
  onRetry: (name: string, key: string) => void;
  busyKey: string | null;
}) {
  const [selectedLane, setSelectedLane] = useState<SchedulerGateLane | null>(
    null,
  );
  const [tab, setTab] = useState<QueueTab>("asks");
  const [showIdle, setShowIdle] = useState(false);

  const totalImmediate = data.lanes.reduce(
    (sum, l) => sum + l.scopesReadyImmediate + l.asksReadyImmediate,
    0,
  );
  const totalRoutine = data.lanes.reduce(
    (sum, l) => sum + l.scopesReadyRoutine + l.asksReadyRoutine,
    0,
  );

  const filteredAsks = selectedLane
    ? data.asks.filter((a) => a.lane === selectedLane)
    : data.asks;
  const filteredScopes = selectedLane
    ? data.scopes.filter((s) => s.lane === selectedLane)
    : data.scopes;
  const filteredPasses = selectedLane
    ? data.passes.filter((p) => p.lane === selectedLane)
    : data.passes;
  const filteredRecent = selectedLane
    ? data.recentPasses.filter((r) => r.lane === selectedLane)
    : data.recentPasses;

  const visibleScopes = showIdle
    ? filteredScopes
    : filteredScopes.filter(
        (s) =>
          s.immediateReady + s.routineReady + s.claimed + s.waiting + s.stuck >
          0,
      );

  const admissionLabel = data.quietHoursActive ? "Quiet hours" : "Daylight";
  const admissionContext = data.drain
    ? `Drain ${data.drain.phase} · ${formatCount(data.drain.processed)} processed`
    : data.quietHoursEndsAt
      ? `Routine resumes ${formatCompactRelative(data.quietHoursEndsAt, now)}`
      : data.dirty.neonHasDirty
        ? "Dirty signal armed"
        : "Idle";

  return (
    <Stack gap="lg">
      <KeyNumbers
        layout="strip"
        label="Scheduler summary"
        items={[
          {
            id: "immediate",
            label: "Ready now",
            value: formatCount(totalImmediate),
            context: `${data.slots.scopeBatchSize} scopes · ${data.slots.askBatchSize} asks per batch`,
          },
          {
            id: "routine",
            label: "Routine backlog",
            value: formatCount(totalRoutine),
            context: `${data.slots.immediateToRoutineRatio} immediate to routine share`,
          },
          {
            id: "slots",
            label: "Pass slots",
            value: `${data.slots.passesRunning} / ${data.slots.passesCapacity}`,
            context: `${data.slots.activeRuns} / ${data.slots.coordinatorCapacity} coordinator runs`,
          },
          {
            id: "admission",
            label: "Admission",
            value: admissionLabel,
            context: admissionContext,
          },
        ]}
      />

      <LaneCards
        lanes={data.lanes}
        selectedLane={selectedLane}
        onSelectLane={setSelectedLane}
      />

      <Section
        headingAs="h2"
        title="Fair-share queues"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {tab !== "recent" ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setShowIdle((prev) => !prev)}
              >
                {showIdle ? "Hide idle" : "Show idle"}
              </Button>
            ) : null}
            <Picker
              mode="segmented"
              label="Queue type"
              compact
              options={QUEUE_TABS}
              value={tab}
              onValueChange={(value) => {
                const next = QUEUE_TABS.find((t) => t.value === value)?.value;
                if (next) setTab(next);
              }}
            />
          </div>
        }
      >
        {tab === "asks" ? (
          <AsksTable
            asks={filteredAsks}
            askBatchSize={data.slots.askBatchSize}
            showIdle={showIdle}
            now={now}
          />
        ) : null}

        {tab === "scopes" ? (
          <StaticTable
            rows={visibleScopes}
            rowKey={(row) => row.kind}
            emptyMessage="No dirty or stuck scopes in this view."
            columns={[
              {
                id: "kind",
                header: "Scope kind",
                rowHeader: true,
                cellClassName: "font-mono",
                cell: (row) => row.kind,
              },
              {
                id: "lane",
                header: "Lane",
                cell: (row) => <LaneTag lane={row.lane} />,
              },
              {
                id: "immediate",
                header: "Immediate",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatCount(row.immediateReady),
              },
              {
                id: "routine",
                header: "Routine",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatCount(row.routineReady),
              },
              {
                id: "claimed",
                header: "Claimed",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatCount(row.claimed),
              },
              {
                id: "waiting",
                header: "Waiting",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatCount(row.waiting),
              },
              {
                id: "stuck",
                header: "Stuck",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) =>
                  row.stuck > 0 ? (
                    <span className="text-destructive">
                      {formatCount(row.stuck)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">0</span>
                  ),
              },
              {
                id: "oldest",
                header: "Oldest ready",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => relativeTime(row.oldestReadyAt, now),
              },
            ]}
          />
        ) : null}

        {tab === "passes" ? (
          <PassesTable
            passes={filteredPasses}
            passesRunning={data.slots.passesRunning}
            passesCapacity={data.slots.passesCapacity}
            showIdle={showIdle}
            now={now}
            onPromote={onPromote}
            onRetry={onRetry}
            busyKey={busyKey}
          />
        ) : null}

        {tab === "recent" ? (
          <StaticTable
            rows={filteredRecent}
            rowKey={(row) => String(row.id)}
            emptyMessage="No completed passes recorded in the last 24 hours."
            columns={[
              {
                id: "name",
                header: "Pass",
                rowHeader: true,
                cellClassName: "font-mono",
                cell: (row) => row.name,
              },
              {
                id: "lane",
                header: "Lane",
                cell: (row) => <LaneTag lane={row.lane} />,
              },
              {
                id: "duration",
                header: "Duration",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => formatDuration(row.durationMs),
              },
              {
                id: "done",
                header: "Finished",
                headClassName: NUM_HEAD,
                cellClassName: NUM,
                cell: (row) => relativeTime(row.doneAt, now),
              },
            ]}
          />
        ) : null}
      </Section>
    </Stack>
  );
}

export function QueueSchedulerPage({
  paneSwitcher,
  renderedAt,
}: {
  paneSwitcher: ReactNode;
  renderedAt: number;
}) {
  const options = schedulerStatusQueryOptions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const query = useQuery({
    ...options,
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data || data.quietHoursActive) return false;
      const busy =
        data.dirty.neonHasDirty ||
        data.slots.passesRunning > 0 ||
        data.lanes.some((l) => laneTotal(l) > 0);
      return busy ? POLL_MS : false;
    },
  });

  const drain = useMutation({
    mutationFn: () => machinery.drainNow.call({}),
    onSuccess: (res) => {
      toast.success(res.existing ? "Joined active drain" : "Drain started");
      void query.refetch();
    },
    onError: (error: Error) => showErrorToast(error, "Drain didn't start"),
  });

  const promote = useMutation({
    mutationFn: (input: { name: string; key: string }) => {
      setBusyKey(`${input.name}\u0000${input.key}`);
      return machinery.promotePass.call(input);
    },
    onSuccess: (res, input) => {
      toast.success(
        res.promoted
          ? `Promoted ${input.name}`
          : `${input.name} is already immediate`,
      );
      void query.refetch();
    },
    onError: (error: Error) => showErrorToast(error, "Promote failed"),
    onSettled: () => setBusyKey(null),
  });

  const retry = useMutation({
    mutationFn: (input: { name: string; key: string }) => {
      setBusyKey(`${input.name}\u0000${input.key}`);
      return machinery.retryPass.call(input);
    },
    onSuccess: (res, input) => {
      toast.success(
        res.retried
          ? `Queued retry for ${input.name}`
          : `${input.name} was not waiting or failed`,
      );
      void query.refetch();
    },
    onError: (error: Error) => showErrorToast(error, "Retry failed"),
    onSettled: () => setBusyKey(null),
  });

  const now = useDisplayNow() ?? renderedAt;

  return (
    <Page
      variant="list"
      title="Pipelines"
      layout="full"
      bodyGutter="standard"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Refresh
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={drain.isPending}
            onClick={() => drain.mutate()}
          >
            Drain now
          </Button>
          {paneSwitcher}
        </div>
      }
    >
      {query.isError ? (
        <ErrorDisplay
          title="queue scheduler"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : !query.data ? (
        <Stack gap="md" aria-busy="true">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-48 w-full" />
        </Stack>
      ) : (
        <SchedulerBody
          data={query.data}
          now={now}
          busyKey={busyKey}
          onPromote={(name, key) => promote.mutate({ name, key })}
          onRetry={(name, key) => retry.mutate({ name, key })}
        />
      )}
    </Page>
  );
}
