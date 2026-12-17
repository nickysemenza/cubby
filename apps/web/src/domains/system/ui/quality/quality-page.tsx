import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { EntityIntegrityTab } from "~/entity/platform/entity-integrity-tab";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { NightModeIcon } from "~/ui/icons/night-mode.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

import { FreshnessStrip } from "../freshness-strip";
import { ExternalIdsPane } from "./external-ids-pane";
import { LineagePane } from "./lineage-pane";
import type { QualityView } from "./quality-search";
import { ScorecardPane } from "./scorecard-pane";
import type { QualityData } from "./shared";

const VIEWS = [
  { value: "scorecard", label: "Scorecard" },
  { value: "external-ids", label: "External IDs" },
  { value: "lineage", label: "Lineage" },
  { value: "integrity", label: "Integrity" },
] as const satisfies readonly { value: QualityView; label: string }[];

function Pane({
  view,
  data,
  revision,
}: {
  view: QualityView;
  data: QualityData;
  revision: string | null;
}) {
  switch (view) {
    case "external-ids":
      return <ExternalIdsPane data={data} />;
    case "lineage":
      return <LineagePane data={data} revision={revision} />;
    default:
      return <ScorecardPane data={data} />;
  }
}

function ProjectionFreshnessStrip({ enabled }: { enabled: boolean }) {
  const exec = useQuery({
    ...ai.executionMetrics.queryOptions(undefined),
    enabled,
    retry: false,
  });
  const recompute = exec.data?.derivedRecompute;
  if (!enabled) return null;
  if (exec.isError && !recompute) {
    return (
      <p data-projection-freshness="" className="text-xs text-muted-foreground">
        Derived projection backlog unavailable (Quality snapshot unaffected).
      </p>
    );
  }
  if (!recompute) return null;
  const pendingWrites = recompute.pending.reduce(
    (sum, row) => sum + row.rows,
    0,
  );
  const oldestDirtyMs = Math.max(
    0,
    ...recompute.pending.map((row) => row.oldestAgeMs),
  );
  const stage =
    recompute.health === "error"
      ? ("stuck" as const)
      : recompute.health === "warning"
        ? ("needs_you" as const)
        : recompute.draining || pendingWrites > 0
          ? ("working" as const)
          : ("done" as const);
  const label =
    recompute.health === "error"
      ? "Lagging"
      : recompute.health === "warning"
        ? "Delayed"
        : recompute.draining
          ? "Draining"
          : "Current";

  return (
    <div
      data-projection-freshness=""
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-hairline-soft pb-2 text-xs"
    >
      <Facts
        layout="inline"
        facts={[
          {
            label: "Projections",
            value: (
              <StateBadge
                option={{ label, stage }}
                phase={stage === "done" ? "finished" : "active"}
                reason={recompute.summary}
              />
            ),
          },
          ...(pendingWrites > 0
            ? [
                {
                  label: "Dirty writes",
                  value: `${formatCount(pendingWrites)} (oldest ${formatDuration(oldestDirtyMs)})`,
                  className: "font-mono tabular-nums",
                },
              ]
            : []),
          ...(recompute.drains && recompute.drains.batches > 0
            ? [
                {
                  label: "Drain lag p50 / p95",
                  value: `${formatDuration(recompute.drains.lagMsP50)} / ${formatDuration(recompute.drains.lagMsP95)}`,
                  className: "font-mono tabular-nums",
                },
              ]
            : []),
        ]}
      />
      <span className="text-muted-foreground">
        Read-only observation · never triggers repair on navigation
      </span>
    </div>
  );
}

/**
 * `/system/quality`: the quality rollups behind one snapshot strip, switched
 * by `view`. The integrity graph reads its own catalog and never waits on the
 * snapshot.
 */
export function QualityPage({
  view = "scorecard",
  onViewChange,
}: {
  view?: QualityView;
  onViewChange: (view: QualityView) => void;
}) {
  const queryClient = useQueryClient();
  const read = useQuery(
    observability.qualityOverview.queryOptions({ preferSnapshot: true }),
  );
  const refresh = useMutation({
    mutationFn: () =>
      observability.qualityOverview.call({ forceRefresh: true }),
    onSuccess: (result) =>
      queryClient.setQueryData(
        observability.qualityOverview.queryKey({ preferSnapshot: true }),
        result,
      ),
  });
  const overview = read.data;
  const staleAt =
    overview?.meta.stale && !overview.meta.quietHoursActive
      ? overview.meta.computedAt
      : null;
  const attempted = useRef<string | null>(null);
  const { mutate, isPending } = refresh;
  useEffect(() => {
    if (
      !staleAt ||
      attempted.current === staleAt ||
      isPending ||
      view === "integrity"
    )
      return;
    attempted.current = staleAt;
    mutate();
  }, [staleAt, isPending, mutate, view]);
  const until = overview?.meta.quietHoursUntil
    ? ` until ${formatInstant(overview.meta.quietHoursUntil, "clock")} PT`
    : "";

  return (
    <Stack gap="md">
      <Picker
        mode="segmented"
        label="Quality view"
        compact
        options={VIEWS}
        value={view}
        onValueChange={(value) => {
          const next = VIEWS.find((option) => option.value === value)?.value;
          if (next) onViewChange(next);
        }}
      />
      {view === "integrity" ? (
        <EntityIntegrityTab />
      ) : read.isError ? (
        <ErrorDisplay
          title="data quality"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : !overview ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading data quality">
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-5.5 w-full" />
          <Skeleton className="h-5.5 w-2/3" />
        </Stack>
      ) : (
        <Stack gap="md">
          <FreshnessStrip
            meta={overview.meta}
            refreshing={refresh.isPending}
            onRefresh={() => refresh.mutate()}
          />
          {view === "lineage" ? (
            <ProjectionFreshnessStrip
              enabled={
                !overview.meta.nightMode && !overview.meta.quietHoursActive
              }
            />
          ) : null}
          {staleAt ? (
            <output className="text-sm text-warning-ink">
              {refresh.isPending
                ? "Showing an older snapshot while checks refresh."
                : "This snapshot may be out of date."}
            </output>
          ) : null}
          {refresh.isError ? (
            <ErrorDisplay title="a fresh snapshot" error={refresh.error} />
          ) : null}
          {overview.data ? (
            <Pane
              view={view}
              data={overview.data}
              revision={overview.meta.computedAt}
            />
          ) : (
            <EmptyState
              size="page"
              icon={NightModeIcon}
              description={
                overview.meta.quietHoursActive
                  ? `Neon is asleep${until}; rollups return after quiet hours.`
                  : "Refresh to compute the first snapshot."
              }
            >
              No quality snapshot was retained for tonight.
            </EmptyState>
          )}
        </Stack>
      )}
    </Stack>
  );
}
