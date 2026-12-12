import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { GenericDetailEntity } from "./detail-record";
import type { LazyEntitySummaryComponent } from "./summary-contract";

/** The entity's hand-built Summary, or null to fall back to the generic one. */
export function resolveEntitySummaryComponent<E extends GenericDetailEntity>(
  entity: E,
): LazyEntitySummaryComponent<E> | null {
  const summary = getEntityWebPlugin(entity)?.detailSummary;
  if (!summary) return null;
  // SAFETY: `EntityWebPlugin<E>` binds `detailSummary` to entity `E`.
  return summary as unknown as LazyEntitySummaryComponent<E>;
}
