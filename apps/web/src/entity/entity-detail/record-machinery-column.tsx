import { RecordMachineryHeader } from "~/entity/machinery/record-machinery";

import { DetailActivity } from "./detail-activity";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { RecordQualityLine } from "./record-quality";

/**
 * The machinery column: the record's state and what it waits on, its inputs,
 * asks, decisions and cost, every quality check, its provenance and its full
 * activity. Pinned beside the bands on a wide pane; after the facts on a
 * narrow one.
 */
export function RecordMachineryColumn<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  return (
    <div className="grid min-w-0 gap-3">
      <RecordMachineryHeader entity={entity} id={record.id} />
      <RecordQualityLine />
      <DetailActivity entity={entity} id={record.id} />
    </div>
  );
}

/** The narrow pane's status line: state, counts and quality in one row. */
export function RecordMachineryStrip<E extends GenericDetailEntity>(_props: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  return null;
}
