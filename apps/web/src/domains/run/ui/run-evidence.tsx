import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { LoadingLine } from "~/ui/primitives/loading-line";

import {
  RepairEvidenceBody,
  summarizeRepairEvidence,
} from "./browser-repair-run-detail";
import { useRunConsoleData, type RunOut } from "./run-console-shared";

/** Hide the Evidence fold completely when the repair has no captured evidence. */
export function useRunEvidenceVisible(record: RunOut): boolean {
  const data = useRunConsoleData(record);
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
export const RunEvidenceSection: DetailSlotComponent<"run"> = ({ record }) => {
  const data = useRunConsoleData(record);
  const browserState = data.conversation?.browserState;
  if (data.runQuery.isPending || (data.history.isLoading && data.hasAgent)) {
    return <LoadingLine label="Loading evidence…" />;
  }
  if (!browserState) return null;
  return (
    <RepairEvidenceBody runPublicId={record.id} browserState={browserState} />
  );
};
