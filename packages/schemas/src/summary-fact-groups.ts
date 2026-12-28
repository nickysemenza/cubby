import type { CompiledEntityPresentation } from "./entity-definitions/definition/presentation-schema";

/**
 * The fields one entity's record page leads with, then each group of facts in
 * page order. Takes the summary, so a client that loads one entity's metadata
 * reads it without importing every entity's.
 */
export const summaryFactGroups = ({
  page,
}: Pick<CompiledEntityPresentation, "page">): {
  figures: readonly string[];
  groups: readonly (readonly string[])[];
} => ({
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
});
