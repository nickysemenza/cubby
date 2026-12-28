import {
  type DetailSlotComponent,
  type SectionLoadReport,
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
 * What a repair read, and how far that read has got. Evidence is a record of
 * what happened, so it comes from the last good conversation: a stream that
 * drops withdraws the repair's questions, never what it already found.
 */
function useRunEvidence(record: RunOut) {
  const data = useRunConsoleData(record);
  const conversation = data.traceConversation;
  const browserState = conversation?.browserState;
  const summary = summarizeRepairEvidence(browserState);
  const agentError = data.agentSnapshot.error ?? data.history.error;
  const error = data.runQuery.error ?? agentError ?? undefined;
  const retry = () => {
    if (data.runQuery.isError) void data.runQuery.refetch();
    if (agentError) data.refreshConversation();
  };
  const pending =
    data.runQuery.isPending ||
    (data.hasAgent &&
      conversation === undefined &&
      (data.history.isLoading ||
        (data.observing && data.agentSnapshot.phase === "connecting")));

  const load = ((): SectionLoadReport => {
    if (summary !== null)
      return error ? { state: "ready", error, retry } : { state: "ready" };
    if (error) return { state: "error", error, retry };
    return { state: pending ? "pending" : "empty" };
  })();
  return { load, summary, browserState };
}

/**
 * Keep the Evidence fold visible while loading or on failure so a pending or
 * errored read never vanishes; hide only once settled with no evidence.
 */
export function useRunEvidenceVisible(record: RunOut): boolean {
  return useRunEvidence(record).load.state !== "empty";
}

/** One-line summary in the folded Evidence section heading. */
export const RunEvidenceSummary: DetailSlotComponent<"run"> = ({ record }) => {
  const { summary } = useRunEvidence(record);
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
  const { load, browserState } = useRunEvidence(record);
  useReportSectionLoad(place, load);

  if (load.state === "pending")
    return <LoadingLine label="Loading evidence…" />;
  // On a page the section's frame shows the failure and its Retry.
  const failure =
    load.error !== undefined && !place?.reportLoad ? (
      <ErrorDisplay
        error={load.error}
        title="evidence"
        onRetry={() => load.retry?.()}
      />
    ) : null;
  return (
    <>
      {failure}
      {load.state === "ready" && browserState ? (
        <RepairEvidenceBody
          runPublicId={record.id}
          browserState={browserState}
        />
      ) : null}
    </>
  );
};
