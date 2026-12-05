import { MoonStarsIcon } from "@phosphor-icons/react/dist/csr/MoonStars";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { EntityIntegrityTab } from "~/entity/platform/entity-integrity-tab";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { Picker } from "~/ui/combobox/picker";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Stack } from "~/ui/layout/stack";
import { Skeleton } from "~/ui/primitives/skeleton";

import { ExternalIdsPane } from "./external-ids-pane";
import { FreshnessStrip } from "./freshness-strip";
import { LineagePane } from "./lineage-pane";
import { ScorecardPane } from "./scorecard-pane";
import type { QualityData } from "./shared";

export const qualityView = z.enum([
  "scorecard",
  "external-ids",
  "lineage",
  "integrity",
]);
type QualityView = z.infer<typeof qualityView>;

const VIEWS = [
  { value: "scorecard", label: "Scorecard" },
  { value: "external-ids", label: "External IDs" },
  { value: "lineage", label: "Lineage" },
  { value: "integrity", label: "Integrity graph" },
] as const satisfies readonly { value: QualityView; label: string }[];

function Pane({ view, data }: { view: QualityView; data: QualityData }) {
  switch (view) {
    case "external-ids":
      return <ExternalIdsPane data={data} />;
    case "lineage":
      return <LineagePane data={data} />;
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
  const read = useQuery(observability.qualityOverview.queryOptions({}));
  const refresh = useMutation({
    mutationFn: () =>
      observability.qualityOverview.call({ forceRefresh: true }),
    onSuccess: (result) =>
      queryClient.setQueryData(
        observability.qualityOverview.queryKey({}),
        result,
      ),
  });
  const overview = read.data;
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
          {refresh.isError ? (
            <ErrorDisplay title="a fresh snapshot" error={refresh.error} />
          ) : null}
          {overview.data ? (
            <Pane view={view} data={overview.data} />
          ) : (
            <EmptyState
              size="page"
              icon={MoonStarsIcon}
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
