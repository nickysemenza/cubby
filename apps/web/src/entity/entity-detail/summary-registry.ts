import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { GenericDetailEntity } from "./detail-record";
import type { LazyEntitySummaryComponent } from "./summary-contract";

/** Optional domain content inside the shared Summary. */
export function resolveEntitySummaryComponent<E extends GenericDetailEntity>(
  entity: E,
): LazyEntitySummaryComponent<E> | null {
  const summary = getEntityWebPlugin(entity)?.detailSummary;
  if (!summary) return null;
  // SAFETY: `EntityWebPlugin<E>` binds `detailSummary` to entity `E`.
  return summary as unknown as LazyEntitySummaryComponent<E>;
}

/** Whether the domain summary replaces the shared masthead and hero figures. */
export const entitySummaryHasCover = (entity: GenericDetailEntity): boolean =>
  getEntityWebPlugin(entity)?.detailSummaryCover === true;

/** Whether the domain summary follows the shared body instead of replacing it. */
export const entitySummaryIsAppended = (entity: GenericDetailEntity): boolean =>
  getEntityWebPlugin(entity)?.detailSummaryAppended === true;

/** The header button that opens this kind's summary from Full Record. */
export const entitySummaryAction = (entity: GenericDetailEntity) =>
  getEntityWebPlugin(entity)?.detailSummaryAction;
