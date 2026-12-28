import type { Entity } from "./entity";
import { entitySummary } from "./generated/entity-summary.gen";

/** The fields a record page leads with, then each group of facts in page order. */
export const recordFactGroups = (
  entity: Entity,
): { figures: readonly string[]; groups: readonly (readonly string[])[] } => {
  const { detail, page } = entitySummary[entity];
  // SECTIONS-SHIM: an old page lists its facts in its own order.
  if (detail.sections.length > 0)
    return {
      figures: detail.summary.flatMap((slot) =>
        slot.kind === "fields" ? slot.fields : [],
      ),
      groups: detail.sections.flatMap((item) =>
        item.kind === "fields" ? [item.fields] : [],
      ),
    };
  return {
    figures: page.sections.flatMap(({ body }) =>
      body.kind === "figures"
        ? body.figures.flatMap(({ output }) =>
            output.startsWith("field:") ? [output.slice("field:".length)] : [],
          )
        : [],
    ),
    groups: [
      ...page.sections.flatMap(({ body }) =>
        body.kind === "facts" ? [body.fields] : [],
      ),
      page.remainder.page.fields,
    ],
  };
};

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
