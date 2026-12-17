import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { EntityIntegrityTab } from "~/entity/platform/entity-integrity-tab";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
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
