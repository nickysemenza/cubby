import type { Entity } from "./entity";
import { entitySummary } from "./generated/entity-summary.gen";

/** The page's own answers: its figures, then its first fact group. */
const pageFactKeys = (entity: Entity): readonly string[] => {
  const { detail, page } = entitySummary[entity];
  // SECTIONS-SHIM: an old page lists its preview facts in its own order.
  if (detail.sections.length > 0) {
    const section = detail.sections.find((item) => item.kind === "fields");
    return [
      ...detail.summary.flatMap((slot) =>
        slot.kind === "fields" ? slot.fields : [],
      ),
      ...(section?.kind === "fields" ? section.fields : []),
    ];
  }
  const figures = page.sections.flatMap(({ body }) =>
    body.kind === "figures"
      ? body.figures.flatMap(({ output }) =>
          output.startsWith("field:") ? [output.slice("field:".length)] : [],
        )
      : [],
  );
  const facts = page.sections.find(({ body }) => body.kind === "facts")?.body;
  return [
    ...figures,
    ...(facts?.kind === "facts" ? facts.fields : page.remainder.page.fields),
  ];
};

/** One ordered roster for hover previews, graph cards, and compact records. */
export function entityPreviewFieldKeys(entity: Entity): readonly string[] {
  const { detail, titleField } = entitySummary[entity];
  if (detail.preview.length) return detail.preview;
  return [...new Set(pageFactKeys(entity))].filter(
    (key) =>
      key !== titleField &&
      key !== detail.hero.chip &&
      key !== detail.hero.breadcrumb,
  );
}
