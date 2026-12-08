import { machineryCountLine } from "@cubby/schemas/field-envelope-presentation";

import { useMachinery } from "~/entity/machinery/record-machinery";
import { useMachineryLens } from "~/lib/hooks/use-machinery-lens";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { QualityTally, useQualityTally } from "./record-quality";

/**
 * What the Machinery lens adds to a record: its code and entity key, the
 * machinery counts (open asks, inputs, decisions) and the quality tally, in
 * one mono line at the head of the machinery column. Nothing while the lens
 * is off.
 */
export function RecordLensMarkers<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const { on } = useMachineryLens();
  const read = useMachinery({ entity, id: record.id });
  const tally = useQualityTally();
  if (!on) return null;
  const machinery = read.data?.machinery;
  return (
    <div
      data-lens-markers
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground tabular-nums"
    >
      <span className="rounded-sm border border-hairline px-1 text-foreground">
        {record.id}
      </span>
      <span>{entity}</span>
      {machinery ? <span>{machineryCountLine(machinery)}</span> : null}
      {tally ? <QualityTally /> : null}
    </div>
  );
}
