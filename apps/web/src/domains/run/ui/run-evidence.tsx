import {
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

import {
  RepairEvidenceBody,
  summarizeRepairEvidence,
} from "./browser-repair-run-detail";
import { useRunConsoleData, type RunOut } from "./run-console-shared";

/**
 * Keep the Evidence fold visible while loading or on failure so a pending or
 * errored read never vanishes; hide only once settled with no evidence.
 */
export function useRunEvidenceVisible(record: RunOut): boolean {
  const data = useRunConsoleData(record);
  const pending =
    data.runQuery.isPending || (data.history.isLoading && data.hasAgent);
  const failed =
    data.runQuery.isError || (data.history.isError && data.hasAgent);
  if (pending || failed) return true;
  return summarizeRepairEvidence(data.conversation?.browserState) !== null;
}

/** One-line summary in the folded Evidence section heading. */
export const RunEvidenceSummary: DetailSlotComponent<"run"> = ({ record }) => {
  const data = useRunConsoleData(record);
  const summary = summarizeRepairEvidence(data.conversation?.browserState);
  if (!summary) return null;
  return (
    <span className="text-xs text-muted-foreground tabular-nums">
      {summary}
    </span>
  );
};

/** Folded Evidence section for purchase repair runs: visited pages and staged photos. */
export const RunEvidenceSection: DetailSlotComponent<"run"> = ({
  record,
  place,
}) => {
  const data = useRunConsoleData(record);
  const browserState = data.conversation?.browserState;
  const hasEvidence = summarizeRepairEvidence(browserState) !== null;
  const pending =
    data.runQuery.isPending || (data.history.isLoading && data.hasAgent);
  const error = data.runQuery.isError
    ? data.runQuery.error
    : data.hasAgent && data.history.isError
      ? data.history.error
      : undefined;
  const retry = () => {
    if (data.runQuery.isError) void data.runQuery.refetch();
    if (data.hasAgent && data.history.isError) void data.history.refetch();
  };

  useReportSectionLoad(
    place,
    pending && !hasEvidence
      ? { state: "pending" }
      : error !== undefined && !hasEvidence
        ? { state: "error", error, retry }
        : hasEvidence
          ? {
              state: "ready",
              error,
              retry: error !== undefined ? retry : undefined,
            }
          : { state: "empty" },
  );

  if (pending && !browserState) {
    return <LoadingLine label="Loading evidence…" />;
  }
  if (error !== undefined && !browserState) {
    // When rendered inside PageSection, SectionFrame renders the failure + Retry.
    return place?.reportLoad ? null : (
      <ErrorDisplay error={error} title="evidence" onRetry={retry} />
    );
  }
  if (!browserState) return null;
  return (
    <>
      {error !== undefined && !place?.reportLoad ? (
        <ErrorDisplay error={error} title="evidence" onRetry={retry} />
      ) : null}
      <RepairEvidenceBody runPublicId={record.id} browserState={browserState} />
    </>
  );
};
