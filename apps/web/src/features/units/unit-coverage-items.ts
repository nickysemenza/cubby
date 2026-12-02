import type { AllProblems } from "@cubby/schemas/problems";

// Pure, JSX-free core of the merged "Unit coverage" section, split out from
// unit-coverage-fix.tsx so it's unit-testable (a .unit.test.ts can't import a
// .tsx that pulls in `~/`-aliased React modules — see the vitest-unit-tsx-alias
// note). The card rendering + inline-fix forms stay in the .tsx.

type NoMappings = AllProblems["productsWithoutMappings"][number];
type Islanded = AllProblems["productsWithIslandedMappings"][number];
type PartialCoverage = AllProblems["ingredientsWithPartialCoverage"][number];
type TitleSize = AllProblems["productsWithTitleDerivableSize"][number];

/**
 * The "can't fully convert" problems unified into one list: a product with no
 * conversion graph at all (`none`), an ingredient that has only a price so it
 * can reach nothing but money (`partial`), one fragmented into islands
 * (`islanded`), or one whose own title already states the size it is missing
 * (`titleSize`). They share the inline fix (add conversions) and differ only in
 * the pre-fill hint, so they render in one "Unit coverage" section.
 *
 * `titleSize` is the only one of the four classed `coverage` rather than
 * `defect` — it is a ~1,400-row enrichment backlog that new products keep
 * refilling, not something driven to zero.
 */
export type UnitCoverageItem =
  | ({ kind: "none" } & NoMappings)
  | ({ kind: "partial" } & PartialCoverage)
  | ({ kind: "islanded" } & Islanded)
  | ({ kind: "titleSize" } & TitleSize);
