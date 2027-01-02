import { docSlug } from "./doc-paths";

export interface DocSectionMeta {
  slug: string;
  title: string;
  group: string;
  sourcePath?: string;
}

const DOCS_PREFIX = "../../../../../../docs/guide/";
// Only keys (no dynamic imports or React components) so the route loader
// checks slugs without pulling doc UI or markdown modules into the router graph.
const markdownPaths = Object.keys(
  import.meta.glob<string>("../../../../../../docs/guide/**/*.md", {
    query: "?url",
    import: "default",
  }),
);

function sectionTitle(filename: string): string {
  const title = filename.replace(/\.md$/i, "");
  if (title.toLowerCase() === "readme") return "Overview";
  return title
    .replaceAll("-", " ")
    .replace(/^\p{L}/u, (letter) => letter.toUpperCase());
}

const referenceSectionMeta: DocSectionMeta[] = [
  { slug: "concepts", title: "Concepts", group: "Reference" },
  { slug: "features", title: "Features", group: "Reference" },
];

const markdownSectionMeta: DocSectionMeta[] = markdownPaths
  .sort((left, right) => {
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
  .map((modulePath) => {
    const sourcePath = modulePath.slice(DOCS_PREFIX.length);
    const parts = sourcePath.split("/");
    return {
      slug: docSlug(sourcePath),
      title: sectionTitle(parts.at(-1)!),
      group: parts.length > 1 ? sectionTitle(parts[0]!) : "Guide",
      sourcePath,
    };
  });

export const docSectionMeta: DocSectionMeta[] = [
  ...markdownSectionMeta,
  ...referenceSectionMeta,
];

export function getDocSectionMeta(slug: string): DocSectionMeta | undefined {
  return docSectionMeta.find((section) => section.slug === slug);
}
