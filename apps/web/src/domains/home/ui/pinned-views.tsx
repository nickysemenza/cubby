import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { homePinnedViews } from "@cubby/schemas/entity-roster";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Suspense } from "react";

import { EntityIcon, isBrowserRoutedEntity } from "~/entity/entities";
import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { entityListHref, entityListSearch } from "~/entity/entity-list-href";
import { useEntityMetadata } from "~/entity/metadata";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import {
  type ViewDefinition,
  toViewDefinition,
} from "~/entity/model/view-manifest";
import { formatCount } from "~/lib/number-format";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";

import { HomeCard, HomeLedgerLine, HomeList } from "./home-list";

type PinnedView = {
  entity: ListEntity & BrowserRoutedEntity;
  view: ViewDefinition;
};

const isListEntity = (entity: string): entity is ListEntity =>
  listEntities.some((candidate) => candidate === entity);

/** Saved views declared `pin: { surface: "home" }`, in declared order. */
const pinnedViews: PinnedView[] = homePinnedViews
  .flatMap(({ entity, view }) =>
    isListEntity(entity) && isBrowserRoutedEntity(entity)
      ? [{ entity, view: toViewDefinition(view) }]
      : [],
  )
  .sort((a, b) => (a.view.pin?.order ?? 0) - (b.view.pin?.order ?? 0));

/**
 * Home's "Your views" rail: one row per pinned saved view, opening the generic
 * list with that view's exact filters, sort, and layout. `@me` stays in the
 * URL, so each member's row counts their own records.
 */
export function PinnedViews() {
  if (pinnedViews.length === 0) return null;
  return (
    <HomeCard>
      <Section title="Your views" headingAs="h2" ruled>
        <HomeList label="Your views">
          {pinnedViews.map((pin) => (
            <QuerySection
              key={`${pin.entity}:${pin.view.id}`}
              title={pin.view.label}
              fallback={
                <HomeLedgerLine name={<Skeleton className="h-4 w-24" />} />
              }
            >
              <PinnedViewRow {...pin} />
            </QuerySection>
          ))}
        </HomeList>
      </Section>
    </HomeCard>
  );
}

function PinnedViewRow({ entity, view }: PinnedView) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const search = entityListSearch(queryClient, entity, view);
  const { data } = useSuspenseQuery(
    entityListFor(entity).queryOptions(
      compileEntityListInput(queryClient, entity, search, {
        pageSize: 1,
        includeCount: true,
      }),
    ),
  );
  const total = data.meta.totalCount;
  const pinLinks = view.pin && "links" in view.pin ? view.pin.links : undefined;
  const links = pinLinks?.flatMap((link) =>
    isListEntity(link.entity) && isBrowserRoutedEntity(link.entity)
      ? [{ ...link, entity: link.entity }]
      : [],
  );
  return (
    <HomeLedgerLine
      name={
        <>
          <EntityIcon
            entity={entity}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <Link
            to={entityListHref(queryClient, entity, view)}
            aria-label={`${view.label}${total === undefined ? "" : `, ${total}`}`}
            className="truncate underline-offset-2 outline-none hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {view.label}
          </Link>
        </>
      }
      digest={
        links?.length ? (
          <span className="flex flex-wrap gap-x-2">
            {links.map((link) => (
              <Suspense
                key={`${link.entity}:${link.view}`}
                fallback={<Skeleton className="h-4 w-24" />}
              >
                <PinnedViewLink {...link} />
              </Suspense>
            ))}
          </span>
        ) : undefined
      }
      figure={total === undefined ? "—" : formatCount(total)}
    />
  );
}

function PinnedViewLink({
  entity,
  view,
  label,
}: {
  entity: PinnedView["entity"];
  view: string;
  label: string;
}) {
  const queryClient = useQueryClient();
  const { summary } = useEntityMetadata(entity);
  const target = summary.list.savedViews.find(({ id }) => id === view);
  if (!target) return null;
  return (
    <Link
      to={entityListHref(queryClient, entity, toViewDefinition(target))}
      aria-label={target.label}
      className="inline-flex items-center rounded-sm whitespace-normal outline-none hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:min-h-11"
    >
      {label}
    </Link>
  );
}
