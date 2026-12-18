import type { ReportRecordRow } from "@cubby/schemas/entity-report";
import { Suspense } from "react";

import { collectionActionFor } from "./collection-actions";

type Action = NonNullable<ReportRecordRow["actions"]>[number];

/**
 * One declared verb. The action registry is erased to `never` because each verb reads its own
 * entity's record; the slot only hands a verb the record of the entity whose slot declared it.
 */
export function ReportVerb({
  action,
  record,
  row = null,
}: {
  action: Action;
  record: object;
  row?: ReportRecordRow | null;
}) {
  const Verb = collectionActionFor(action);
  // SAFETY: a report builder offers a verb only on the slot of the entity its plan names, and
  // `record` is that entity's loaded detail record.
  const typed = record as never;
  return (
    <Suspense fallback={null}>
      {/* oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry */}
      <Verb record={typed} item={row} />
    </Suspense>
  );
}
