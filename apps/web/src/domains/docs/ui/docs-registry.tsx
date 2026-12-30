import { lazy, type ReactNode } from "react";

import type { GuideSegment } from "../guide-segments";
import { docSectionMeta, type DocSectionMeta } from "./docs-meta";

// This registry is imported by the eager route tree. Each Markdown guide is
// pre-rendered at build/dev time by `docsPrerender()` into a lazy module of
// static HTML + Mermaid segments, so neither the Worker nor browser runs
// react-markdown/remark-gfm for docs and a guide loads only when opened.
const ConceptsSection = lazy(() =>
  import("./sections/concepts-section").then((m) => ({
    default: m.ConceptsSection,
  })),
);
const FeaturesSection = lazy(() =>
  import("./sections/features-section").then((m) => ({
    default: m.FeaturesSection,
  })),
);

export interface DocSection extends DocSectionMeta {
  render: () => ReactNode;
}

const REFERENCE_RENDERERS: Record<string, () => ReactNode> = {
  concepts: () => <ConceptsSection />,
  features: () => <FeaturesSection />,
};

const DOCS_PREFIX = "../../../../../../docs/guide/";
const guideModules = import.meta.glob<readonly GuideSegment[]>(
  "../../../../../../docs/guide/**/*.md",
  { query: "?cubby-guide", import: "default" },
);

/** The sidebar and route use the same source-backed list. */
export const docSections: DocSection[] = docSectionMeta.map((meta) => {
  if (!meta.sourcePath) {
    const render = REFERENCE_RENDERERS[meta.slug];
    if (!render)
      throw new Error(`Missing docs renderer for reference slug: ${meta.slug}`);
    return { ...meta, render };
  }
  const load = guideModules[`${DOCS_PREFIX}${meta.sourcePath}`];
  if (!load)
    throw new Error(`Missing docs guide module for path: ${meta.sourcePath}`);
  const GuideSection = lazy(async () => {
    const [segments, { GuideDoc }] = await Promise.all([
      load(),
      import("./components/guide-doc"),
    ]);
    return {
      default: () => <GuideDoc segments={segments} />,
    };
  });
  return {
    ...meta,
    render: () => <GuideSection />,
  };
});

export function getDocSection(slug: string): DocSection | undefined {
  return docSections.find((section) => section.slug === slug);
}
