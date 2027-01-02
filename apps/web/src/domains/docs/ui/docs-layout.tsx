import { Link, Outlet, useLocation } from "@tanstack/react-router";
import { groupBy } from "es-toolkit";
import { useEffect, useState } from "react";

import { Page } from "~/entity/page/page";
import {
  Disclosure,
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Stack } from "~/ui/surfaces/stack";

import { docSections } from "./docs-registry";

const DOCS_NAV_LINK_CLASS =
  "block rounded-md px-2 py-1 text-sm transition-colors hover:bg-muted max-md:flex max-md:min-h-11 max-md:items-center";

function DocsNavGroup({
  group,
  sections,
  activeSlug,
}: {
  group: string;
  sections: typeof docSections;
  activeSlug?: string;
}) {
  const active = sections.some((section) => section.slug === activeSlug);
  const [open, setOpen] = useState(group === "Reference" || active);

  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);

  return (
    <DisclosureRoot state={{ open, onOpenChange: setOpen }}>
      <DisclosureTrigger className="my-0 w-full px-2 eyebrow lg:min-h-8">
        {group}
      </DisclosureTrigger>
      <DisclosureBody className="mt-1">
        {sections.map((section) => (
          <Link
            key={section.slug}
            to="/docs/$section"
            params={{ section: section.slug }}
            className={DOCS_NAV_LINK_CLASS}
            activeProps={{ className: "bg-muted font-medium" }}
          >
            {section.title}
          </Link>
        ))}
      </DisclosureBody>
    </DisclosureRoot>
  );
}

const groupedDocSections = Object.entries(
  groupBy(docSections, (section) => section.group),
);

function DocsNavigation({ activeSlug }: { activeSlug?: string }) {
  return (
    <Stack gap="md">
      {groupedDocSections.map(([group, sections]) => (
        <DocsNavGroup
          key={group}
          group={group}
          sections={sections}
          activeSlug={activeSlug}
        />
      ))}
    </Stack>
  );
}

/**
 * Two-pane docs shell. Folders from the repo's docs tree can be expanded
 * independently, and the current folder opens on direct navigation.
 */
function DocsLayout() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const currentSlug = pathname.split("/").at(-1);

  return (
    <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
      <Panel tone="default" className="lg:hidden">
        <Disclosure summary="Browse documentation">
          <nav
            aria-label="Documentation"
            className="max-h-[60dvh] overflow-y-auto overscroll-contain"
          >
            <DocsNavigation activeSlug={currentSlug} />
          </nav>
        </Disclosure>
      </Panel>
      <nav
        aria-label="Documentation"
        className="hidden overscroll-contain lg:sticky lg:top-20 lg:block lg:max-h-[calc(100dvh-6rem)] lg:w-56 lg:shrink-0 lg:overflow-y-auto"
      >
        <DocsNavigation activeSlug={currentSlug} />
      </nav>

      <div className="min-w-0 flex-1 text-sm leading-6 [&_li]:max-w-prose [&_li]:leading-6 [&_p]:max-w-prose [&_p]:leading-6">
        <Outlet />
      </div>
    </div>
  );
}

export function DocsLayoutPage() {
  return (
    <Page variant="list" title="Documentation">
      <DocsLayout />
    </Page>
  );
}
