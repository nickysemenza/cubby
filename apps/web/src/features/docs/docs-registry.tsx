import { lazy, type ReactNode } from "react";

import { docSlug } from "./doc-paths";

// This registry is imported by the eager route tree. Keep react-markdown
// behind lazy imports and emit Markdown as static assets so guide text does
// not enter executable client chunks. The server reads the same files as lazy
// raw modules, so a guide streams as markup and the Worker loads its text only
// when that guide renders.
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

export interface DocSection {
  slug: string;
  title: string;
  group: string;
  sourcePath?: string;
  render: () => ReactNode;
}

const referenceSections: DocSection[] = [
  {
    slug: "concepts",
    title: "Concepts",
    group: "Reference",
    render: () => <ConceptsSection />,
  },
  {
    slug: "features",
    title: "Features",
    group: "Reference",
    render: () => <FeaturesSection />,
  },
];

const DOCS_PREFIX = "../../../../../docs/guide/";
const markdownModules = import.meta.glob<string>(
  "../../../../../docs/guide/**/*.md",
  { query: "?url", import: "default" },
);
const serverMarkdown = import.meta.env.SSR
  ? import.meta.glob<string>("../../../../../docs/guide/**/*.md", {
      query: "?raw",
      import: "default",
    })
  : undefined;

function sectionTitle(filename: string): string {
  const title = filename.replace(/\.md$/i, "");
  if (title.toLowerCase() === "readme") return "Overview";
  return title
    .replaceAll("-", " ")
    .replace(/^\p{L}/u, (letter) => letter.toUpperCase());
}

const markdownSections: DocSection[] = Object.entries(markdownModules)
  .sort(([left], [right]) => {
    const leftPath = left.slice(DOCS_PREFIX.length);
    const rightPath = right.slice(DOCS_PREFIX.length);
    if (leftPath === "README.md") return -1;
    if (rightPath === "README.md") return 1;
    const leftNested = leftPath.includes("/");
    const rightNested = rightPath.includes("/");
    return (
      Number(leftNested) - Number(rightNested) || left.localeCompare(right)
    );
  })
  .map(([modulePath, load]) => {
    const sourcePath = modulePath.slice(DOCS_PREFIX.length);
    const parts = sourcePath.split("/");
    const GuideSection = lazy(async () => {
      const [sourceUrl, { GuideDoc }] = await Promise.all([
        load(),
        import("./components/guide-doc"),
      ]);
      return {
        default: () => (
          <GuideDoc
            sourcePath={sourcePath}
            sourceUrl={sourceUrl}
            serverSource={serverMarkdown?.[modulePath]}
          />
        ),
      };
    });

    return {
      slug: docSlug(sourcePath),
      title: sectionTitle(parts.at(-1)!),
      group: parts.length > 1 ? parts[0]! : "Guide",
      sourcePath,
      render: () => <GuideSection />,
    };
  });

/** The sidebar and route use the same source-backed list. */
export const docSections: DocSection[] = [
  ...markdownSections,
  ...referenceSections,
];

export const DEFAULT_DOC_SLUG = docSlug("README.md");

export function getDocSection(slug: string): DocSection | undefined {
  return docSections.find((section) => section.slug === slug);
}
