import { getRouteApi, Link, notFound } from "@tanstack/react-router";
import { cn } from "cn";
import { useId } from "react";

import { DEFAULT_DOC_SLUG } from "~/domains/docs/ui/doc-paths";
import { getDocSection } from "~/domains/docs/ui/docs-registry";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";

const route = getRouteApi("/docs/$section");

export function DocsSectionNotFound() {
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

export function DocsSectionPage() {
  const { section } = route.useParams();
  const entry = getDocSection(section);

  // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router notFound control flow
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
