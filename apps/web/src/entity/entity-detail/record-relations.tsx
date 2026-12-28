import type {
  ConnectedPathNode,
  ConnectedRecordsPreviewOutput,
} from "@cubby/schemas/connected-records";
import type { Entity } from "@cubby/schemas/entity";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import { embeddableEntitySchema } from "@cubby/schemas/search";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, lazy, Suspense, useId } from "react";

import type { RelatednessInput } from "~/contracts/relatedness.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityIcon, entityPluralLabel } from "~/entity/entities";
import { entityMetadata } from "~/entity/metadata";
import { ambiguousConnectionLabels } from "~/entity/relationships/connection-paths";
import { supportsEntityGraph } from "~/entity/relationships/entity-relations";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { relatedness } from "~/integrations/tanstack-query/generated/domains/relatedness.gen";
import { formatCount } from "~/lib/number-format";
import {
  useBand,
  useSectionCount,
  useSectionEmpty,
} from "~/ui/data-ink/table/detail-section-state";
import type { IndexedSection } from "~/ui/data-ink/table/indexed-sections";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";

import type { GenericDetailEntity } from "./detail-record";

const RelatednessRail = lazy(() =>
  import("~/entity/relatedness/relatedness-rail").then((module) => ({
    default: module.RelatednessRail,
  })),
);

/** Records each linked kind names; its "+N" opens the rest. */
const PREVIEW_ROWS = 3;

/** One compiled relation section of the record's declaration. */
type RecordRelationSection = Extract<
  CompiledEntityPresentation["detail"]["sections"][number],
  { kind: "relation" }
>;

type ConnectedView = ConnectedRecordsPreviewOutput["views"][number];
/** One witnessed route from the record to a connected record. */
type ConnectionRoute = readonly ConnectedPathNode[];

/**
 * The record's one connections read: a view per linked kind
 * (`entity:<kind>`). The connection map and the glance read it with these
 * exact options, so they share one request and one count.
 */
export const connectionsPreviewOptions = (
  entity: GenericDetailEntity,
  recordId: string,
) =>
  entityGraph.connectedRecordsPreview.queryOptions({
    source: { entityKind: entity, entityId: recordId },
    limit: PREVIEW_ROWS,
  });

/** A view's distinct routes over its loaded records, shortest first. */
function routesOf(view: ConnectedView): ConnectionRoute[] {
  const routes = new Map<string, ConnectionRoute>();
  for (const item of view.items)
    for (const path of item.paths) {
      // Routes through different records along the same steps are one route.
      const steps = path
        .slice(1)
        .map((node) => `${node.entityKind}:${node.via?.label ?? ""}`)
        .join(">");
      if (!routes.has(steps)) routes.set(steps, path);
    }
  return [...routes.values()].sort((left, right) => left.length - right.length);
}

/**
 * The route's relationship steps: the nodes a declared relationship arrives
 * at. Records a relationship's storage passes through carry no step.
 */
const relationSteps = (route: ConnectionRoute) =>
  route.slice(1).filter((node) => node.via !== undefined);

/**
 * How the record reaches a kind, from its shortest route: "via <kind>" through
 * another kind, "as <step>" for the record's own relationship when its name
 * says more than either kind's, then the number of distinct routes.
 */
function edgeOf(view: ConnectedView, routes: readonly ConnectionRoute[]) {
  const [shortest] = routes;
  if (!shortest) return undefined;
  const steps = relationSteps(shortest);
  const through = steps.at(-2);
  const source = shortest[0]?.entityKind;
  // An inverse step is named for the record's own kind ("Purchases" on a
  // Purchase's Accounts); it says nothing the row does not.
  const named = [
    view.title,
    entityPluralLabel(view.targetEntity),
    source ? entityPluralLabel(source) : view.title,
  ].map((name) => name.toLocaleLowerCase());
  // Every direct relationship the row's records arrive by, in route order. A
  // kind reached both ways (a Location's parent and its children) names each
  // side; naming only the first route's step labelled a parent "Child
  // locations".
  const directSteps = [
    ...new Set(
      routes.flatMap((route) => {
        const routeSteps = relationSteps(route);
        const label = routeSteps.at(-1)?.via?.label;
        return routeSteps.length === 1 && label ? [label] : [];
      }),
    ),
  ].filter((label) => !named.includes(label.toLocaleLowerCase()));
  const lead = through
    ? `via ${entityPluralLabel(through.entityKind)}`
    : directSteps.length > 0
      ? `as ${directSteps.join(" / ")}`
      : undefined;
  const parts = [
    ...(lead ? [lead] : []),
    ...(routes.length > 1 ? [`${formatCount(routes.length)} paths`] : []),
  ];
  if (parts.length === 0) return undefined;
  return {
    label: parts.join(" · "),
    route: steps
      .flatMap((node) => (node.via ? [node.via.label] : []))
      .join(" → "),
  };
}

interface MapRow {
  view: ConnectedView;
  nested: boolean;
  edge: ReturnType<typeof edgeOf>;
  /** The declared relation band that lists these records. */
  anchor: RecordRelationSection | undefined;
}

/**
 * One row per linked kind, in the preview's order. A kind every loaded route
 * reaches through one other linked kind's relationship follows that kind, one
 * level in; the record's own relationships stay at the top.
 */
function mapRows(
  linked: readonly ConnectedView[],
  relations: readonly RecordRelationSection[],
): MapRow[] {
  const routes = new Map<Entity, ConnectionRoute[]>(
    linked.map((view) => [view.targetEntity, routesOf(view)] as const),
  );
  const throughKind = (target: Entity): Entity | undefined => {
    const kinds = new Set(
      (routes.get(target) ?? []).map(
        (route) => relationSteps(route).at(-2)?.entityKind,
      ),
    );
    const [kind] = kinds;
    return kinds.size === 1 &&
      kind !== undefined &&
      kind !== target &&
      routes.has(kind)
      ? kind
      : undefined;
  };
  const parentOf = new Map<Entity, Entity>();
  for (const view of linked) {
    const parent = throughKind(view.targetEntity);
    if (parent !== undefined && throughKind(parent) === undefined)
      parentOf.set(view.targetEntity, parent);
  }
  const row = (view: ConnectedView): MapRow => {
    const viewRoutes = routes.get(view.targetEntity) ?? [];
    // A band of the same kind through another relationship lists other
    // records (a Product's seller Vendors are not its Brand), so the jump
    // needs the relationship the loaded routes start with.
    const first = new Set(
      viewRoutes.map((route) => relationSteps(route)[0]?.via?.relationshipKey),
    );
    return {
      view,
      nested: parentOf.has(view.targetEntity),
      edge: edgeOf(view, viewRoutes),
      anchor: relations.find(
        (section) =>
          section.plan?.target === view.targetEntity &&
          first.has(section.relation),
      ),
    };
  };
  return linked.flatMap((view) =>
    parentOf.has(view.targetEntity)
      ? []
      : [
          row(view),
          ...linked
            .filter(
              (child) => parentOf.get(child.targetEntity) === view.targetEntity,
            )
            .map(row),
        ],
  );
}

/**
 * The record's connection map: a tree of the kinds it links to, each one row
 * (its count, first records, how they connect and a jump to the band that
 * lists them), then the kinds it has nothing in as ghost chips. Kinds come
 * from the one connections read, so a kind is drawn once.
 */
function ConnectionMap({
  entity,
  recordId,
  relations,
}: {
  entity: GenericDetailEntity;
  recordId: string;
  relations: readonly RecordRelationSection[];
}) {
  const navigate = useNavigate();
  const query = useQuery(connectionsPreviewOptions(entity, recordId));
  const views = query.data?.views ?? [];
  const linked = views.filter((view) => view.totalCount > 0);
  useSectionCount(
    query.data
      ? linked.reduce((sum, view) => sum + view.totalCount, 0)
      : undefined,
  );
  useSectionEmpty(query.isSuccess && linked.length === 0);
  if (query.isError) return <QueryError query={query} title="connections" />;
  if (query.isPending)
    return <output className="text-xs text-muted-foreground">Loading…</output>;
  const unlinked = views.filter((view) => view.totalCount === 0);
  const jump = (id: string) =>
    void navigate({
      to: ".",
      search: true,
      hash: id,
      resetScroll: false,
      hashScrollIntoView: false,
    });
  return (
    <div className="grid min-w-0 gap-y-1.5">
      {linked.length > 0 ? (
        <RecordPillHost host="strip">
          <ul className="relative min-w-0 pl-4 before:absolute before:top-2.75 before:bottom-2.75 before:left-0 before:border-l before:border-hairline-strong before:content-['']">
            {mapRows(linked, relations).map((row) => (
              <ConnectionRow
                key={row.view.viewKey}
                row={row}
                entity={entity}
                recordId={recordId}
                onJump={jump}
              />
            ))}
          </ul>
        </RecordPillHost>
      ) : null}
      {unlinked.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="mr-1 text-xs font-medium text-muted-foreground">
            Not linked
          </span>
          {unlinked.map((view) => (
            <span
              key={view.viewKey}
              className="inline-flex h-4.5 items-center gap-1 rounded-sm border border-dashed border-hairline-strong px-1.5 text-xs text-muted-foreground"
            >
              {view.title}
              <span className="font-mono tabular-nums">0</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One linked kind on one 22px line. Below 30rem of pane the edge label drops
 * and the kind column narrows; names always truncate on the line.
 */
function ConnectionRow({
  row: { view, nested, edge, anchor },
  entity,
  recordId,
  onJump,
}: {
  row: MapRow;
  entity: GenericDetailEntity;
  recordId: string;
  onJump: (id: string) => void;
}) {
  const ambiguous = ambiguousConnectionLabels(
    view.items.map((item) => item.target),
  );
  const more = view.totalCount - view.items.length;
  return (
    <li
      className={cn(
        "relative grid h-5.5 min-w-0 grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)_1rem] items-center gap-x-2.5 border-b border-hairline-soft text-sm @min-[30rem]/record:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)_auto_1rem]",
        !nested &&
          "before:absolute before:top-2.75 before:-left-4 before:w-3 before:border-t before:border-hairline-strong before:content-['']",
      )}
    >
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5",
          nested &&
            "relative pl-4.5 before:absolute before:-top-1.5 before:left-1.5 before:h-3 before:w-2 before:border-b before:border-l before:border-hairline-strong before:content-['']",
        )}
      >
        <EntityIcon
          entity={view.targetEntity}
          aria-hidden
          className="size-3.5 shrink-0"
        />
        <span className="truncate">{view.title}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
          {formatCount(view.totalCount)}
        </span>
      </span>
      <span className="flex min-w-0 items-center overflow-hidden whitespace-nowrap">
        {view.items.map((item, index) => (
          <Fragment key={`${item.target.entityKind}:${item.target.entityId}`}>
            {index > 0 ? (
              <span className="shrink-0 text-muted-foreground">,&nbsp;</span>
            ) : null}
            {/* Later names give way first, so the first reads whole. */}
            <span
              className={cn(
                "flex min-w-0",
                index === 0 && "max-w-full shrink-0",
              )}
            >
              <EntityRefLink
                entity={item.target.entityKind}
                id={item.target.entityId}
                name={
                  ambiguous.has(item.target.label)
                    ? `${item.target.label} · ${item.target.entityId}`
                    : item.target.label
                }
                displayImage={item.target.image}
                bare={
                  !item.target.image && item.target.entityKind !== "ledgerParty"
                }
              />
            </span>
          </Fragment>
        ))}
        {more > 0 ? (
          <Link
            to="/graph"
            search={{
              source: entity,
              id: recordId,
              view: view.viewKey,
              mode: "records",
            }}
            aria-label={`All ${formatCount(view.totalCount)} ${view.title.toLocaleLowerCase()}`}
            className="ml-1.5 shrink-0 font-mono text-xs text-muted-foreground tabular-nums hover:text-link"
          >
            +{formatCount(more)}
          </Link>
        ) : null}
      </span>
      <span
        title={edge?.route || undefined}
        className="hidden max-w-56 truncate text-right text-xs text-muted-foreground @min-[30rem]/record:block"
      >
        {edge?.label}
      </span>
      {anchor ? (
        <a
          href={`#${anchor.id}`}
          title={`Jump to ${anchor.title}`}
          aria-label={`Jump to ${anchor.title}`}
          className="grid size-4 place-items-center rounded-sm text-muted-foreground outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.preventDefault();
            onJump(anchor.id);
          }}
        >
          <MoveDownIcon aria-hidden className="size-3" />
        </a>
      ) : (
        <span aria-hidden />
      )}
    </li>
  );
}

/** The band's command: the record's whole graph. A ghost band has none. */
function GraphLink({
  entity,
  recordId,
}: {
  entity: GenericDetailEntity;
  recordId: string;
}) {
  const band = useBand();
  if (band?.empty === true) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      nativeButton={false}
      render={
        <Link
          to="/graph"
          search={{ source: entity, id: recordId }}
          aria-label="Open the connections graph"
        />
      }
    >
      Graph
      <OpenIcon />
    </Button>
  );
}

/**
 * The record's connection map as its band, the reserved `relations` anchor:
 * its count matches the total across linked kinds in the rail. Null for an entity without a
 * graph. `relations` are the record's declared web relation sections in
 * declared order; a kind one of them lists jumps to it.
 */
export function connectionMapBand(
  _queryClient: QueryClient,
  {
    entity,
    recordId,
    relations,
  }: {
    entity: GenericDetailEntity;
    recordId: string;
    relations: readonly RecordRelationSection[];
  },
): IndexedSection | null {
  if (!supportsEntityGraph(entity)) return null;
  return {
    id: "relations",
    title: "Connections",
    headerAction: <GraphLink entity={entity} recordId={recordId} />,
    content: (
      <ConnectionMap
        entity={entity}
        recordId={recordId}
        relations={relations}
      />
    ),
  };
}

/** Maximum linked records shown inline in the right rail before "All N →". */
const RAIL_CONNECTED_LIMIT = 4;

/**
 * Keep only connections that are not already owned by another section on this
 * page. A direct 1-hop path through a relationship outside `allowedRelations`
 * means another section (or a drawn reference fact) already links that record.
 */
export function filterConnectedPreviewViews(
  views: readonly ConnectedView[],
  allowedRelations?: readonly string[],
): ConnectedView[] {
  const nonEmpty = views.filter((view) => view.totalCount > 0);
  if (allowedRelations === undefined) return nonEmpty;
  const allowed = new Set(allowedRelations);
  const keepItem = (item: ConnectedView["items"][number]): boolean => {
    if (item.paths.length === 0) return true;
    const directKeys = item.paths.flatMap((path) => {
      const steps = relationSteps(path);
      const key = steps.length === 1 ? steps[0]?.via?.relationshipKey : null;
      return key ? [key] : [];
    });
    if (directKeys.length === 0) return true;
    return directKeys.some((key) => allowed.has(key));
  };
  return nonEmpty.flatMap((view) => {
    if (view.items.length === 0) return [view];
    const items = view.items.filter(keepItem);
    if (items.length === 0) return [];
    const excluded = view.items.length - items.length;
    return [
      {
        ...view,
        items,
        totalCount: Math.max(items.length, view.totalCount - excluded),
      },
    ];
  });
}

/**
 * The rail's Connected section: top linked records as pills from the same
 * preview the Connections band reads (one request), with a clear count of
 * linked types vs total graph records and an "All N →" link.
 */
export function RecordConnectedPills({
  entity,
  recordId,
  allowedRelations,
}: {
  entity: GenericDetailEntity;
  recordId: string;
  /** Direct relationship keys left to Connected; other 1-hop links stay out. */
  allowedRelations?: readonly string[];
}) {
  const headingId = useId();
  const query = useQuery({
    ...connectionsPreviewOptions(entity, recordId),
    enabled: supportsEntityGraph(entity),
  });
  const views = filterConnectedPreviewViews(
    query.data?.views ?? [],
    allowedRelations,
  );
  if (views.length === 0) return null;
  const seen = new Set<string>();
  const targets = views
    .flatMap((view) => view.items.map((item) => item.target))
    .filter((target) => {
      const key = `${target.entityKind}:${target.entityId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const visibleTargets = targets.slice(0, RAIL_CONNECTED_LIMIT);
  const total = views.reduce((sum, view) => sum + view.totalCount, 0);
  return (
    <section
      aria-labelledby={headingId}
      data-connected-records
      className="grid min-w-0 gap-1.5"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3
          id={headingId}
          className="text-xs font-semibold text-foreground-strong"
        >
          Connected
        </h3>
        <span className="font-mono text-2xs font-normal text-muted-foreground tabular-nums">
          {formatCount(total)} · {countLabel(views.length, "type")}
        </span>
      </div>
      <RecordPillHost host="strip">
        <ul className="flex min-w-0 flex-wrap gap-1">
          {visibleTargets.map((target) => (
            <li
              key={`${target.entityKind}:${target.entityId}`}
              className="flex max-w-full min-w-0"
            >
              <EntityRefLink
                entity={target.entityKind}
                id={target.entityId}
                name={target.label}
                displayImage={target.image}
              />
            </li>
          ))}
        </ul>
      </RecordPillHost>
      {total > visibleTargets.length ? (
        <Link
          to="/graph"
          search={{ source: entity, id: recordId }}
          className="w-fit text-xs text-link hover:underline"
        >
          All {formatCount(total)} →
        </Link>
      ) : null}
    </section>
  );
}

/**
 * Similar records by embedding. The count waits for a ready index, so an
 * index still to build keeps its command visible.
 */
function SimilarRecords({
  entity,
  recordId,
}: {
  entity: RelatednessInput["entity"];
  recordId: string;
}) {
  const query = useQuery(
    relatedness.forEntity.queryOptions({ entity, id: recordId }),
  );
  useSectionCount(
    query.data?.status === "ready" ? query.data.items.length : undefined,
  );
  return (
    <Suspense
      fallback={
        <output className="text-xs text-muted-foreground">Loading…</output>
      }
    >
      <RelatednessRail entity={entity} id={recordId} />
    </Suspense>
  );
}

/** The record's Similar band; null for an entity without relatedness signals. */
export function similarBand(
  queryClient: QueryClient,
  { entity, recordId }: { entity: GenericDetailEntity; recordId: string },
): IndexedSection | null {
  const similar = embeddableEntitySchema.safeParse(entity);
  if (
    !similar.success ||
    entityMetadata(queryClient, entity).descriptor.relatednessSignals.length ===
      0
  )
    return null;
  return {
    id: "similar",
    title: "Similar",
    content: <SimilarRecords entity={similar.data} recordId={recordId} />,
  };
}
