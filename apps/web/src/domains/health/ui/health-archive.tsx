import type { HealthStatusPresentation } from "@cubby/schemas/health";
import { type LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { STALE_RUN_MS } from "@cubby/schemas/values/client-constants";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { useQuery } from "@tanstack/react-query";
import { createElement, type ReactNode, useState } from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import type { Icon } from "~/ui/icon";
import { ActiveEnergyIcon } from "~/ui/icons/active-energy.gen";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { BodyCompositionIcon } from "~/ui/icons/body-composition.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { EnergyExpenditureIcon } from "~/ui/icons/energy-expenditure.gen";
import { ExerciseIcon } from "~/ui/icons/exercise.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { FiberIcon } from "~/ui/icons/fiber.gen";
import { HeartRateVariabilityIcon } from "~/ui/icons/heart-rate-variability.gen";
import { HeartRateIcon } from "~/ui/icons/heart-rate.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { MeasurementChart } from "./measurement-chart";
import { displayValue, displayUnit } from "./measurement-units";

function healthMeasurementIcon(type: string): Icon {
  if (type.endsWith("BodyMass")) return WeightIcon;
  if (
    type.endsWith("BodyFatPercentage") ||
    type.endsWith("BodyMassIndex") ||
    type.endsWith("LeanBodyMass")
  ) {
    return BodyCompositionIcon;
  }
  if (type.includes("Sleep")) return SleepIcon;
  if (type.endsWith("StepCount") || type.includes("WalkingRunning")) {
    return StepsIcon;
  }
  if (type.endsWith("ActiveEnergyBurned")) return ActiveEnergyIcon;
  if (type.endsWith("BasalEnergyBurned")) return EnergyExpenditureIcon;
  if (type.includes("HeartRateVariability")) return HeartRateVariabilityIcon;
  if (type.includes("HeartRate")) return HeartRateIcon;
  if (type.includes("ExerciseTime") || type.includes("Workout")) {
    return ExerciseIcon;
  }
  if (type.endsWith("DietaryEnergyConsumed")) return CaloriesIcon;
  if (type.endsWith("DietaryProtein")) return ProteinIcon;
  if (type.endsWith("DietaryCarbohydrates")) return CarbsIcon;
  if (type.endsWith("DietaryFatTotal")) return FatIcon;
  if (type.endsWith("DietaryFiber")) return FiberIcon;
  if (type.includes("Energy")) return CaloriesIcon;
  return ActivityIcon;
}

const ephemeral = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;
function useHealthStatus(member?: LedgerPartyShortcode) {
  return useQuery({
    ...health.status.queryOptions({ member }),
    ...ephemeral,
    // The iPhone reports a running sync every 10 s; follow it closely while it works.
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data?.connected) return false;
      const working =
        data.run &&
        ["recent", "history", "catchUp"].includes(data.run.phase) &&
        data.reportedAt &&
        Date.now() - Date.parse(data.reportedAt) < STALE_RUN_MS;
      return working || !data.coverage.length ? 5000 : 60000;
    },
  });
}
export function HealthArchive({
  member: externalMember,
  hideMemberPicker = false,
}: {
  member?: LedgerPartyShortcode;
  hideMemberPicker?: boolean;
} = {}) {
  const [internalMember, setInternalMember] = useState<LedgerPartyShortcode>();
  const member = hideMemberPicker ? externalMember : internalMember;
  const status = useHealthStatus(member);
  return (
    <Stack gap="md">
      {!hideMemberPicker ? (
        <Row gap="sm" className="flex-wrap">
          {status.data?.members.map((item) => (
            <Button
              key={item.id}
              variant={item.id === status.data.member ? "secondary" : "ghost"}
              aria-pressed={item.id === status.data.member}
              onClick={() => setInternalMember(item.id)}
            >
              {item.name}
            </Button>
          ))}
        </Row>
      ) : null}
      <ArchiveForMember
        key={member ?? "current"}
        member={member}
        status={status}
      />
    </Stack>
  );
}
function MeasurementRow({
  type,
  title,
  current,
  record,
  check,
  item,
  now,
  onSelect,
}: {
  type: string;
  title: string;
  current: string | undefined;
  record:
    | NonNullable<
        ReturnType<typeof useHealthStatus>["data"]
      >["coverage"][number]
    | undefined;
  check:
    | NonNullable<ReturnType<typeof useHealthStatus>["data"]>["checks"][number]
    | undefined;
  item: HealthStatusPresentation["measurements"][number] | undefined;
  now: number;
  onSelect: () => void;
}) {
  const checkedAt = item?.checkedAt ?? record?.checkedAt;
  const stale = Boolean(checkedAt && now - Date.parse(checkedAt) > 86400000);
  const subtitle =
    item?.dateSpan ??
    (record
      ? record.count
        ? "Date unavailable"
        : "No samples returned"
      : "Waiting for first sync");
  const syncIssue =
    !record &&
    check &&
    ["failed", "unavailable", "waitingForUnlock"].includes(check.state)
      ? check.state === "waitingForUnlock"
        ? "Waiting for iPhone unlock"
        : "Sync unavailable"
      : null;
  const recordStateLabel =
    record?.count === 0 && item?.stateLabel === "No samples returned"
      ? "Checked"
      : (item?.stateLabel ?? "Checked");
  return (
    <button
      type="button"
      aria-pressed={type === current}
      onClick={onSelect}
      className="group flex w-full items-start gap-2 rounded-md px-2 py-2.5 text-left hover:bg-fill-1 focus-visible:outline-2 focus-visible:-outline-offset-2 aria-pressed:bg-fill-2 aria-pressed:ring-1 aria-pressed:ring-primary aria-pressed:ring-inset"
    >
      {createElement(healthMeasurementIcon(type), {
        className:
          "mt-0.5 size-4 shrink-0 text-muted-foreground group-aria-pressed:text-primary",
        "aria-hidden": true,
      })}
      <div className="min-w-0">
        <span className="block text-sm font-medium">{title}</span>
        <Description size="xs">{subtitle}</Description>
        {check?.earliestAuthorized && (
          <Description size="xs">
            Access from {formatInstant(check.earliestAuthorized, "dateShort")}
          </Description>
        )}
        {syncIssue && <Description size="xs">{syncIssue}</Description>}
      </div>
      {record && (
        <div className="ml-auto shrink-0 text-right text-sm">
          <span className="font-mono tabular-nums">
            {formatCount(record.count)}
          </span>
          <Description
            size="xs"
            className={stale ? "text-warning-ink" : undefined}
          >
            {recordStateLabel}
            {stale && checkedAt ? ` · ${formatRelative(checkedAt)}` : null}
          </Description>
        </div>
      )}
    </button>
  );
}

function deriveArchiveView(
  data: NonNullable<ReturnType<typeof useHealthStatus>["data"]>,
  filter: string,
  showAll: boolean,
  selected: string | undefined,
) {
  const { checks, coverage, types, presentation } = data;
  const measurementByType = new Map(
    (presentation?.measurements ?? []).map((item) => [item.type, item]),
  );
  const titleOf = (type: string) => measurementByType.get(type)?.title ?? type;
  const known = new Map(coverage.map((row) => [row.type, row]));
  const all = [...new Set([...known.keys(), ...types])];
  const query = filter.trim().toLowerCase();
  const empty = new Set(all.filter((type) => !known.get(type)?.count));
  const visible = all
    .filter((type) =>
      query
        ? titleOf(type).toLowerCase().includes(query)
        : showAll || !empty.has(type),
    )
    .sort(
      (a, b) =>
        (known.get(b)?.count ?? 0) - (known.get(a)?.count ?? 0) ||
        titleOf(a).localeCompare(titleOf(b)),
    );
  const current =
    (selected && all.includes(selected) ? selected : undefined) ??
    ["BodyMass", "ActiveEnergyBurned", "HeartRate", "StepCount"]
      .map((t) => "HKQuantityTypeIdentifier" + t)
      .find((t) => known.get(t)?.count) ??
    visible.find((t) => known.get(t)?.count);
  const hasHiddenSyncError =
    !showAll &&
    checks.some(
      (check) =>
        empty.has(check.type) &&
        ["failed", "unavailable", "waitingForUnlock"].includes(check.state),
    );
  return {
    measurementByType,
    titleOf,
    known,
    query,
    empty,
    visible,
    current,
    hasHiddenSyncError,
    story: presentation?.narrative ?? null,
    active: Boolean(presentation?.narrative.syncing),
    oldest: presentation?.summary.oldestSample ?? null,
    total: presentation?.summary.totalSamples ?? 0,
    withData: presentation?.summary.measurementsWithSamples ?? 0,
    currentSupportsChart: Boolean(
      current &&
      (measurementByType.get(current)?.supportsSeriesChart ??
        (current.startsWith("HKQuantityTypeIdentifier") ||
          current === "HKActivitySummaryTypeIdentifier")),
    ),
  };
}

function ArchiveForMember({
  member,
  status,
}: {
  member?: LedgerPartyShortcode;
  status: ReturnType<typeof useHealthStatus>;
}) {
  const [choosing, setChoosing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string>();
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  if (status.isError)
    return (
      <InlineLoadFailure
        title="Health"
        error={status.error}
        isRetrying={status.isFetching}
        onRetry={() => void status.refetch()}
      />
    );
  if (!status.data)
    return status.isPaused ? (
      <Description size="xs">Health unavailable offline.</Description>
    ) : (
      <LoadingLine label="Loading Health…" />
    );
  const { checks, coverage, owner, types, connected } = status.data;
  const view = deriveArchiveView(status.data, filter, showAll, selected);
  const {
    measurementByType,
    titleOf,
    known,
    query,
    empty,
    visible,
    current,
    hasHiddenSyncError,
    story,
    active,
    oldest,
    total,
    withData,
    currentSupportsChart,
  } = view;
  return (
    <Stack gap="lg">
      {story && (
        <SyncHeader story={story} connected={connected}>
          <span>
            <strong>{formatCount(total)}</strong> samples
          </span>
          <span>
            {SHARED_COPY.health.withData}{" "}
            <strong>{formatCount(withData)}</strong>
          </span>
          {oldest && (
            <span>
              Oldest <strong>{formatInstant(oldest, "dateShort")}</strong>
            </span>
          )}
        </SyncHeader>
      )}
      {!coverage.length && !types.length ? (
        <EmptyState size="inline">
          {owner
            ? "Connect Apple Health from the Cubby iPhone app."
            : "No measurements shared yet."}
        </EmptyState>
      ) : (
        <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-2">
            {current && (
              <Button
                variant="outline"
                className="w-full justify-between lg:hidden"
                aria-expanded={choosing}
                onClick={() => setChoosing(!choosing)}
              >
                {titleOf(current)}
                <span>{choosing ? "Close" : "Change measurement"}</span>
              </Button>
            )}
            <div
              className={
                choosing || !current ? "space-y-2" : "hidden space-y-2 lg:block"
              }
            >
              <Input
                aria-label="Find a measurement"
                placeholder="Find a measurement"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              {!query && empty.size > 0 && (
                <Row gap="sm">
                  <Button variant="ghost" onClick={() => setShowAll(!showAll)}>
                    {showAll
                      ? "Hide empty measurements"
                      : "Show all measurements"}
                  </Button>
                  {hasHiddenSyncError && (
                    <Description>
                      Some measurements couldn’t sync. Show all to review them.
                    </Description>
                  )}
                </Row>
              )}
              {visible.length === 0 && (
                <EmptyState size="inline">
                  {query
                    ? "No matching measurements."
                    : "No measurements synced yet."}
                </EmptyState>
              )}
              <div className="max-h-52 divide-y divide-border overflow-y-auto lg:max-h-[65vh]">
                {visible.map((type) => (
                  <MeasurementRow
                    key={type}
                    type={type}
                    title={titleOf(type)}
                    current={current}
                    record={known.get(type)}
                    check={checks.find((check) => check.type === type)}
                    item={measurementByType.get(type)}
                    now={now}
                    onSelect={() => {
                      setSelected(type);
                      setChoosing(false);
                    }}
                  />
                ))}
              </div>
            </div>
          </div>
          {current && (
            <Measurement
              key={current}
              type={current}
              title={titleOf(current)}
              supportsSeriesChart={currentSupportsChart}
              member={member}
              active={active}
            />
          )}
        </div>
      )}
    </Stack>
  );
}
function SyncHeader({
  story,
  connected,
  children,
}: {
  story: HealthStatusPresentation["narrative"];
  connected: boolean;
  children: ReactNode;
}) {
  return (
    <section
      aria-label="Apple Health sync"
      className="space-y-2 border-y border-border py-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <div className="min-w-0">
          <h2
            className={
              "font-semibold" +
              (story.tone === "warning" ? " text-warning-ink" : "")
            }
          >
            {story.title}
          </h2>
          <Description>
            {connected ? "Read-only from iPhone" : "Disconnected"}
            {story.lastCheckedAt &&
              " · Last checked " + formatRelative(story.lastCheckedAt)}
          </Description>
        </div>
        <output className="flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
          {children}
        </output>
      </div>
      {connected && story.historyTotal > 0 && (
        <ProgressMeter
          value={countedProgress({
            done: story.historyDone,
            total: story.historyTotal,
            unit: "types",
          })}
          label={`History imported · ${story.historyDone} of ${story.historyTotal} types`}
          paused={story.tone === "warning" && !story.syncing}
        />
      )}
      {(story.runLine ||
        story.etaLine ||
        story.nowLine ||
        story.nextLine ||
        story.retryAt ||
        story.stalledSince) && (
        <div aria-live="polite" className="space-y-0.5">
          {story.etaLine && (
            <div className="font-medium tabular-nums">{story.etaLine}</div>
          )}
          {story.runLine && (
            <Description
              className={
                "tabular-nums" +
                (story.tone === "warning" ? " text-warning-ink" : "")
              }
            >
              {story.runLine}
            </Description>
          )}
          {story.stalledSince &&
            !story.runLine?.startsWith("Last progress") && (
              <Description>
                Last progress {formatRelative(story.stalledSince)}
              </Description>
            )}
          {story.nowLine && <Description>{story.nowLine}</Description>}
          {story.nextLine && <Description>{story.nextLine}</Description>}
          {story.keepOpenLine && (
            <Description>{story.keepOpenLine}</Description>
          )}
          {story.retryAt && !story.nextLine && (
            <Description>
              Server busy. Retrying at {formatInstant(story.retryAt, "clock")}
            </Description>
          )}
        </div>
      )}
    </section>
  );
}

function Measurement({
  member,
  type,
  title,
  supportsSeriesChart,
  active,
}: {
  member?: LedgerPartyShortcode;
  type: string;
  title: string;
  supportsSeriesChart: boolean;
  active: boolean;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const page = useQuery({
    ...health.browse.queryOptions({
      member,
      type,
      cursor: cursors.at(-1),
      limit: 50,
    }),
    ...ephemeral,
    refetchInterval: active && !cursors.length ? 15000 : false,
  });
  const rows = page.data?.samples ?? [];
  const nextCursor = page.data?.nextCursor;
  return (
    <div className="min-w-0 space-y-4">
      <h2 className="sr-only text-lg font-semibold lg:not-sr-only lg:text-lg lg:font-semibold">
        {title}
      </h2>
      {supportsSeriesChart && (
        <MeasurementChart type={type} member={member} active={active} />
      )}
      <Section title="Recorded samples" headingAs="h3" caption="Newest first">
        {page.isError ? (
          <InlineLoadFailure
            title="these measurements"
            error={page.error}
            isRetrying={page.isFetching}
            onRetry={() => void page.refetch()}
          />
        ) : page.isPending ? (
          page.isPaused ? (
            <Description size="xs">
              Measurements unavailable offline.
            </Description>
          ) : (
            <LoadingLine label="Loading measurements…" />
          )
        ) : !rows.length ? (
          <EmptyState size="inline">No samples returned.</EmptyState>
        ) : null}
        <div className="divide-y divide-border">
          {rows.map((sample) => (
            <div className="py-2" key={sample.uuid}>
              <Disclosure
                keepFolded
                summary={formatInstant(sample.start, "dateShortTime")}
                meta={
                  sample.value === null
                    ? sample.label || sourceName(sample.source)
                    : `${formatCount(displayValue(sample.value, sample.unit), 3)} ${displayUnit(type, sample.unit)}`
                }
              >
                <Description>
                  {sourceName(sample.source)}
                  {sample.end !== sample.start &&
                    " · Ends " + formatInstant(sample.end, "dateShortTime")}
                </Description>
                {sample.label && <Description>{sample.label}</Description>}
                <Description size="xs" className="break-all">
                  {sample.source}
                </Description>
              </Disclosure>
            </div>
          ))}
        </div>
        <Row gap="md">
          {cursors.length > 0 && (
            <Button
              variant="outline"
              onClick={() => setCursors(cursors.slice(0, -1))}
            >
              Newer
            </Button>
          )}
          {nextCursor && (
            <Button
              variant="outline"
              onClick={() => setCursors([...cursors, nextCursor])}
            >
              Older
            </Button>
          )}
        </Row>
      </Section>
    </div>
  );
}

function sourceName(source: string) {
  return source.startsWith("com.apple.")
    ? "Apple Health"
    : source.includes(".")
      ? "Connected app"
      : source;
}
