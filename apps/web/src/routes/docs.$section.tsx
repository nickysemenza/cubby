import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { cn } from "cn";
import { useId } from "react";

import { DEFAULT_DOC_SLUG } from "~/features/docs/doc-paths";
import { getDocSection } from "~/features/docs/docs-registry";
import { pageTitle } from "~/lib/page-title";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";

export const Route = createFileRoute("/docs/$section")({
  // The loader resolves the section lazily so the markdown glob registry stays
  // out of the initial client entry closure.
  head: ({ loaderData }) => ({
    meta: [{ title: pageTitle(loaderData?.title, "Docs") }],
  }),
  loader: loadDocsSection,
  notFoundComponent: DocsSectionNotFound,
  component: DocsSectionRoute,
});

interface DocsSectionLoaderArgs {
  params: { section: string };
}

function loadDocsSection({ params }: DocsSectionLoaderArgs): { title: string } {
  const section = getDocSection(params.section);
  if (!section) throw notFound();
  return { title: section.title };
}

function DocsSectionNotFound() {
  const headingId = useId();

  return (
    <section
      aria-labelledby={headingId}
      className="border-y border-border bg-card px-4 py-6 sm:px-6"
    >
      <div className="max-w-prose">
        <h2 id={headingId} className="text-lg font-semibold">
          Documentation section not found
        </h2>
        <Description className="mt-2">
          This link is no longer available. Browse the current documentation to
          continue.
        </Description>
        <Button
          className="mt-4"
          render={
            <Link to="/docs/$section" params={{ section: DEFAULT_DOC_SLUG }} />
          }
          nativeButton={false}
        >
          Browse documentation
        </Button>
      </div>
    </section>
  );
}

const PLACEHOLDER_LINES = ["w-full", "w-11/12", "w-5/6", "w-4/5", "w-2/3"];

/** A guide's heading and paragraph lines while its section streams. */
function DocsSectionPlaceholder() {
  return (
    <section aria-label="Loading documentation" aria-busy="true">
      <Skeleton className="mb-4 h-8 w-64 max-w-full" />
      <div className="max-w-prose space-y-3">
        {PLACEHOLDER_LINES.map((width) => (
          <Skeleton key={width} className={cn("h-3.5", width)} />
        ))}
      </div>
    </section>
  );
}

function DocsSectionRoute() {
  const { section } = Route.useParams();
  const entry = getDocSection(section);

  if (!entry) throw notFound();

  // Sections are lazy (see docs-registry) and guides read their text; each
  // section gets its own boundary so another section's text never lingers.
  return (
    <QuerySection
      key={section}
      title="this documentation section"
      fallback={<DocsSectionPlaceholder />}
    >
      {entry.render()}
    </QuerySection>
  );
}
