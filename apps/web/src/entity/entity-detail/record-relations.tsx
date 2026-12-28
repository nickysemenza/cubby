import { embeddableEntitySchema } from "@cubby/schemas/search";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useId } from "react";
import type { ReactNode } from "react";

import type { RelatednessInput } from "~/contracts/relatedness.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityMetadata } from "~/entity/metadata";
import { supportsEntityGraph } from "~/entity/relationships/entity-relations";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { formatCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Button } from "~/ui/primitives/button";

import type { GenericDetailEntity } from "./detail-record";

const RelatednessRail = lazy(() =>
  import("~/entity/relatedness/relatedness-rail").then((module) => ({
    default: module.RelatednessRail,
  })),
);

/** Records each linked kind names; its "+N" opens the rest. */
const PREVIEW_ROWS = 3;

/**
 * The record's one connections read: a view per linked kind
 * (`entity:<kind>`). The connection map and the glance read it with these
 * exact options, so they share one request and one count.
 */
export const connectionsPreviewOptions = (
  entity: GenericDetailEntity,
  recordId: string,
  allowedDirectRelations?: readonly string[],
  allowedIndirectViews?: readonly string[],
) =>
  entityGraph.connectedRecordsPreview.queryOptions({
    source: { entityKind: entity, entityId: recordId },
    limit: PREVIEW_ROWS,
    ...(allowedDirectRelations === undefined
      ? {}
      : { allowedDirectRelations: [...allowedDirectRelations].sort() }),
    ...(allowedIndirectViews === undefined
      ? {}
      : { allowedIndirectViews: [...allowedIndirectViews].sort() }),
  });

/** Opens the record's whole graph. */
export function GraphLink({
  entity,
  recordId,
}: {
  entity: GenericDetailEntity;
  recordId: string;
}) {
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

/** Maximum linked records shown inline in the right rail before "All N →". */
const RAIL_CONNECTED_LIMIT = 4;

/**
 * The rail's Connected section: top linked records as pills from the
 * server-filtered preview (one request shared with page planning), with exact
 * uncovered counts and an "All N →" link whenever anything is uncovered.
 */
export function RecordConnectedPills({
  entity,
  recordId,
  allowedRelations,
  allowedViews,
}: {
  entity: GenericDetailEntity;
  recordId: string;
  /** Direct relationship keys left to Connected; filtered on the server before sampling. */
  allowedRelations?: readonly string[];
  /** Curated indirect views left to Connected; other sections draw the rest. */
  allowedViews?: readonly string[];
}) {
  const headingId = useId();
  const query = useQuery({
    ...connectionsPreviewOptions(
      entity,
      recordId,
      allowedRelations,
      allowedViews,
    ),
    enabled: supportsEntityGraph(entity),
  });
  const views = (query.data?.views ?? []).filter((view) => view.totalCount > 0);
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
      {total > 0 ? (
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

/** Similar records by embedding. */
function SimilarRecords({
  entity,
  recordId,
}: {
  entity: RelatednessInput["entity"];
  recordId: string;
}) {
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

/** The record's Similar records; null for an entity without relatedness signals. */
export function similarSection(
  queryClient: QueryClient,
  { entity, recordId }: { entity: GenericDetailEntity; recordId: string },
): ReactNode {
  const similar = embeddableEntitySchema.safeParse(entity);
  if (
    !similar.success ||
    entityMetadata(queryClient, entity).descriptor.relatednessSignals.length ===
      0
  )
    return null;
  return <SimilarRecords entity={similar.data} recordId={recordId} />;
}
