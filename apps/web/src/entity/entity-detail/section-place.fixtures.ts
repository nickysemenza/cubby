import type { CustomSectionPlace } from "./detail-slots";

/** A section drawn in full on a finished record's page, for tests. */
export const sectionPlace = (
  overrides: Partial<CustomSectionPlace> = {},
): CustomSectionPlace => ({
  surface: "page",
  rows: null,
  opening: "finished",
  anchor: (part) => part,
  onOpenAll: () => {},
  reportLoad: () => {},
  ...overrides,
});
