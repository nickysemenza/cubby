import type { CompiledEntityPresentation } from "./entity-definitions/definition/presentation-schema";

/**
 * The fields one entity's record page leads with, then each group of facts in
 * page order. Takes the summary, so a client that loads one entity's metadata
 * reads it without importing every entity's.
 */
export const summaryFactGroups = ({
  detail,
  page,
}: Pick<CompiledEntityPresentation, "detail" | "page">): {
  figures: readonly string[];
  groups: readonly (readonly string[])[];
} => {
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
