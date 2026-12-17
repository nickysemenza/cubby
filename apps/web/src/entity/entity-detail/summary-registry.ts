import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { GenericDetailEntity } from "./detail-record";
import type {
  LazyEntityRecordComponent,
  LazyEntitySummaryComponent,
} from "./summary-contract";

/** The entity's hand-built Summary, or null to fall back to the generic one. */
export function resolveEntitySummaryComponent<E extends GenericDetailEntity>(
  entity: E,
): LazyEntitySummaryComponent<E> | null {
  const summary = getEntityWebPlugin(entity)?.detailSummary;
  if (!summary) return null;
  // SAFETY: `EntityWebPlugin<E>` binds `detailSummary` to entity `E`.
  return summary as unknown as LazyEntitySummaryComponent<E>;
}

/** The entity's hand-built Full Record workspace, or null for the generic dossier. */
export function resolveEntityRecordComponent<E extends GenericDetailEntity>(
  entity: E,
): LazyEntityRecordComponent<E> | null {
  const record = getEntityWebPlugin(entity)?.detailRecord;
  if (!record) return null;
  // SAFETY: `EntityWebPlugin<E>` binds `detailRecord` to entity `E`.
  return record as unknown as LazyEntityRecordComponent<E>;
}
