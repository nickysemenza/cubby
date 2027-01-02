import { createFileRoute, notFound } from "@tanstack/react-router";

import {
  DocsSectionNotFound,
  DocsSectionPage,
} from "#web/route-page/docs/ui/pages/docs-section-page";
import { getDocSectionMeta } from "~/domains/docs/ui/docs-meta";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/docs/$section")({
  // The loader resolves the section lazily so the markdown glob registry stays
  // out of the initial client entry closure.
  head: ({ loaderData }) => ({
    meta: [{ title: pageTitle(loaderData?.title ?? "Not found", "Docs") }],
  }),
  loader: loadDocsSection,
  notFoundComponent: DocsSectionNotFound,
  component: DocsSectionPage,
});

interface DocsSectionLoaderArgs {
  params: { section: string };
}

function loadDocsSection({ params }: DocsSectionLoaderArgs): { title: string } {
  const section = getDocSectionMeta(params.section);
  // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
  if (!section) throw notFound();
  return { title: section.title };
}
