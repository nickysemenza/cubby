import { featureRegistry } from "~/entity/feature-registry";

import type { GenericDetailEntity } from "./detail-record";
import type { LazyEntitySummaryComponent } from "./summary-contract";

/**
 * The entities with a hand-built Summary lens, each a lazy chunk so a record
 * page never loads a Summary it does not draw. `features/registry.tsx` fills
 * it; every other entity composes the shared blocks through
 * `GenericEntitySummary`.
 */
export type DetailSummaryTable = {
  [E in GenericDetailEntity]?: LazyEntitySummaryComponent<E>;
};

/** The entity's hand-built Summary, or null to fall back to the generic one. */
export function resolveEntitySummaryComponent<E extends GenericDetailEntity>(
  entity: E,
): LazyEntitySummaryComponent<E> | null {
  const summaries: DetailSummaryTable = featureRegistry().detailSummaries;
  if (!Object.hasOwn(summaries, entity)) return null;
  return summaries[entity] ?? null;
}
