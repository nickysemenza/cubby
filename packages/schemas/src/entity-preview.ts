import type { Entity } from "./entity";
import { entitySummary } from "./generated/entity-summary.gen";
import { summaryFactGroups } from "./summary-fact-groups";

/** The fields a record page leads with, then each group of facts in page order. */
export const recordFactGroups = (entity: Entity) =>
  summaryFactGroups(entitySummary[entity]);

/** One ordered roster for hover previews, graph cards, and compact records. */
export function entityPreviewFieldKeys(entity: Entity): readonly string[] {
  const { detail, titleField } = entitySummary[entity];
  if (detail.preview.length) return detail.preview;
  const { figures, groups } = recordFactGroups(entity);
  return [...new Set([...figures, ...(groups[0] ?? [])])].filter(
    (key) =>
      key !== titleField &&
      key !== detail.hero.chip &&
      key !== detail.hero.breadcrumb,
  );
}
