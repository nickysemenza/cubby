import type { ProjectionFreshness } from "@cubby/schemas/work-status";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { EntityIntegrityTab } from "~/entity/platform/entity-integrity-tab";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { quietHoursEnd } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { NightModeIcon } from "~/ui/icons/night-mode.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

import { FreshnessStrip } from "../freshness-strip";
import { resolveQuietHoursState } from "../quiet-hours-state";
import { ExternalIdsPane } from "./external-ids-pane";
import { LineagePane } from "./lineage-pane";
import type { QualityView } from "./quality-search";
import type { QualityData } from "./shared";

const VIEWS = [
  { value: "integrity", label: "Integrity" },
  { value: "external-ids", label: "External IDs" },
  { value: "lineage", label: "Lineage" },
] as const satisfies readonly { value: QualityView; label: string }[];

function Pane({
  view,
  data,
  revision,
  quietHours,
}: {
  view: Exclude<QualityView, "integrity">;
  data: QualityData;
  revision: string | null;
  quietHours: boolean;
}) {
  switch (view) {
    case "lineage":
      return (
        <LineagePane data={data} revision={revision} quietHours={quietHours} />
      );
    default:
      return <ExternalIdsPane data={data} />;
  }
}

function ProjectionFreshnessStrip({ enabled }: { enabled: boolean }) {
  const freshness = useQuery({
    queryKey: observability.projectionFreshness.queryKey(undefined),
    queryFn: async () => {
      const now = new Date();
      const until = quietHoursEnd(now);
      if (until) {
        return {
          observedAt: now.toISOString(),
          skippedQuietHours: true,
          quietHoursUntil: until.toISOString(),
          recompute: null,
        } satisfies ProjectionFreshness;
      }
      return observability.projectionFreshness.call(undefined);
    },
    enabled,
    retry: false,
  });
  const [lastGood, setLastGood] = useState<ProjectionFreshness | null>(null);
  useEffect(() => {
    if (freshness.data?.recompute?.available) {
      setLastGood(freshness.data);
    }
  }, [freshness.data]);

  if (!enabled) {
    return (
      <p data-projection-freshness="" className="text-xs text-muted-foreground">
        Derived projection check skipped during quiet hours to keep Neon asleep.
      </p>
    );
  }
  if (freshness.data?.skippedQuietHours) {
    return (
      <p data-projection-freshness="" className="text-xs text-muted-foreground">
        Derived projection check skipped during quiet hours
        {freshness.data.quietHoursUntil
          ? ` until ${formatInstant(freshness.data.quietHoursUntil, "clock")} PT`
          : ""}{" "}
        to keep Neon asleep.
      </p>
    );
  }
  const activeSnapshot = freshness.data?.recompute?.available
    ? freshness.data
    : lastGood;
  const recompute = activeSnapshot?.recompute;
  const refreshFailed =
    activeSnapshot !== null &&
    (freshness.isError ||
      (freshness.data !== undefined && !freshness.data.recompute?.available));

  if (!recompute) {
    if (
      freshness.isError ||
      (freshness.data && !freshness.data.recompute?.available)
    ) {
      return (
        <p
          data-projection-freshness=""
          className="text-xs text-muted-foreground"
        >
          Derived projection backlog unavailable (Quality snapshot unaffected).
        </p>
      );
    }
    return null;
  }

  const pendingWrites = recompute.pendingWrites;
  const queuedSweeps =
    recompute.queuedSweeps ?? recompute.runningSweeps + recompute.waitingSweeps;
  const sweepsKnown = recompute.sweepsKnown ?? true;
  const stage =
    recompute.health === "error"
      ? ("stuck" as const)
      : recompute.health === "warning"
        ? ("needs_you" as const)
        : recompute.draining || pendingWrites > 0 || queuedSweeps > 0
          ? ("working" as const)
          : ("done" as const);
  const label =
    recompute.health === "error"
      ? "Lagging"
      : recompute.health === "warning"
        ? "Delayed"
        : recompute.draining
          ? "Draining"
          : pendingWrites > 0 || queuedSweeps > 0
            ? sweepsKnown
              ? "Queued"
              : "Queued (sweep state unknown)"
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
                  value: `${formatCount(pendingWrites)} (oldest ${formatDuration(recompute.oldestPendingAgeMs)})`,
                  className: "font-mono tabular-nums",
                },
              ]
            : []),
          ...(queuedSweeps > 0
            ? [
                {
                  label: "Sweeps",
                  value: sweepsKnown
                    ? `${formatCount(recompute.runningSweeps)} running · ${formatCount(recompute.waitingSweeps)} waiting`
                    : `${formatCount(queuedSweeps)} queued (live state unavailable)`,
                  className: "font-mono tabular-nums",
                },
              ]
            : []),
          {
            label: "Observed",
            value: formatInstant(activeSnapshot.observedAt, "timestampExact"),
            className: "font-mono tabular-nums",
          },
        ]}
      />
      <span
        className={refreshFailed ? "text-warning-ink" : "text-muted-foreground"}
      >
        {refreshFailed
          ? "Refresh failed — showing last observed projection snapshot."
          : "Read-only observation · never triggers repair on navigation"}
      </span>
    </div>
  );
}

function QualityLoadingSkeleton() {
  return (
    <Stack gap="xs" aria-busy="true" aria-label="Loading data quality">
      <Skeleton className="h-5.5 w-full" />
      <Skeleton className="h-5.5 w-full" />
      <Skeleton className="h-5.5 w-2/3" />
    </Stack>
  );
}

function useQualityOverviewQuery(enabled: boolean) {
  return useQuery({
    ...observability.qualityOverview.queryOptions({ preferSnapshot: true }),
    enabled,
  });
}

function useQualityOverviewRefresh() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      observability.qualityOverview.call({ forceRefresh: true }),
    onSuccess: (result) =>
      queryClient.setQueryData(
        observability.qualityOverview.queryKey({ preferSnapshot: true }),
        result,
      ),
  });
}

function QualitySnapshotSection({
  view,
  read,
  refresh,
  quietHours,
  effectiveQuietHoursUntil,
  staleAt,
}: {
  view: Exclude<QualityView, "integrity">;
  read: ReturnType<typeof useQualityOverviewQuery>;
  refresh: ReturnType<typeof useQualityOverviewRefresh>;
  quietHours: boolean;
  effectiveQuietHoursUntil: string | null;
  staleAt: string | null;
}) {
  const overview = read.data;
  if (!overview) {
    return read.isError ? (
      <QueryError query={read} title="data quality" />
    ) : (
      <QualityLoadingSkeleton />
    );
  }
  const until = effectiveQuietHoursUntil
    ? ` until ${formatInstant(effectiveQuietHoursUntil, "clock")} PT`
    : "";
  return (
    <Stack gap="md">
      {read.isError ? <QueryError query={read} title="data quality" /> : null}
      <FreshnessStrip
        meta={{
          ...overview.meta,
          quietHoursActive: quietHours,
          quietHoursUntil: effectiveQuietHoursUntil,
        }}
        refreshing={refresh.isPending}
        onRefresh={() => refresh.mutate()}
      />
      {view === "lineage" ? (
        <ProjectionFreshnessStrip enabled={!quietHours} />
      ) : null}
      {staleAt ? (
        <output className="text-sm text-warning-ink">
          {refresh.isPending
            ? "Showing an older snapshot while checks refresh."
            : "This snapshot may be out of date."}
        </output>
      ) : null}
      {refresh.isError ? (
        <InlineLoadFailure title="a fresh snapshot" error={refresh.error} />
      ) : null}
      {overview.data ? (
        <Pane
          view={view}
          data={overview.data}
          revision={overview.meta.computedAt}
          quietHours={quietHours}
        />
      ) : (
        <EmptyState
          size="page"
          icon={NightModeIcon}
          description={
            quietHours
              ? `Quiet hours are active${until}. Live reads resume after quiet hours.`
              : "Refresh to compute the first snapshot."
          }
        >
          No quality snapshot was retained for tonight.
        </EmptyState>
      )}
    </Stack>
  );
}

/**
 * `/system/quality`: data integrity checks, external ID coverage, and field
 * lineage behind one view switcher. Integrity reads its own source and never
 * waits on the quality snapshot.
 */
export function QualityPage({
  view = "integrity",
  onViewChange,
}: {
  view?: QualityView;
  onViewChange: (view: QualityView) => void;
}) {
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  const read = useQualityOverviewQuery(view !== "integrity");
  const refresh = useQualityOverviewRefresh();
  const overview = read.data;
  const { quietHoursActive: quietHours, effectiveQuietHoursUntil } =
    resolveQuietHoursState(overview?.meta, now);
  const staleAt = overview?.meta.stale ? overview.meta.computedAt : null;
  const attempted = useRef<string | null>(null);
  const { mutate, isPending } = refresh;
  useEffect(() => {
    if (
      quietHours ||
      !staleAt ||
      attempted.current === staleAt ||
      isPending ||
      view === "integrity"
    )
      return;
    attempted.current = staleAt;
    mutate();
  }, [quietHours, staleAt, isPending, mutate, view]);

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
      ) : (
        <QualitySnapshotSection
          view={view}
          read={read}
          refresh={refresh}
          quietHours={quietHours}
          effectiveQuietHoursUntil={effectiveQuietHoursUntil}
          staleAt={staleAt}
        />
      )}
    </Stack>
  );
}
