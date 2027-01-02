import type { Entity } from "@cubby/schemas/entity";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { useEntityMetadata } from "~/entity/metadata";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { formatCount } from "~/lib/number-format";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Section } from "~/ui/surfaces/section";

import { ambiguousConnectionLabels, connectionRefs } from "./connection-paths";
import { GraphRecordLink } from "./graph-record-content";

/** Only declared useful paths become headline context; generic graph reachability does not. */
export function EntityConnectionContext({
  entity,
  id,
}: {
  entity: Entity;
  id: string;
}) {
  if (!useEntityMetadata(entity).connections.context.length) return null;
  return <ResolvedContext entity={entity} id={id} />;
}

function ResolvedContext({ entity, id }: { entity: Entity; id: string }) {
  const query = useQuery(
    entityGraph.connectedRecordsPreview.queryOptions({
      source: { entityKind: entity, entityId: id },
      limit: 3,
      scope: "context",
    }),
  );
  if (query.isPending)
    return <LoadingLine label="Loading connection context…" />;
  if (query.isError)
    return <QueryError query={query} title="connection context" />;
  const views = query.data.views
    .filter((view) => view.totalCount > 0)
    .slice(0, 4);
  if (!views.length) return null;
  const refs = connectionRefs(views.flatMap((view) => view.items));
  return (
    <EntityDisplayImagesProvider refs={refs}>
      <Section
        title="Connected context"
        headingAs="h2"
        compact
        aria-label="Connection context"
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          {views.map((view) => {
            const ambiguousLabels = ambiguousConnectionLabels(
              view.items.map((item) => item.target),
            );
            return (
              <div key={view.viewKey} className="min-w-0 text-xs">
                <div className="mb-1 text-muted-foreground tabular-nums">
                  {view.title} · {formatCount(view.totalCount)}
                </div>
                <div className="flex flex-wrap gap-1">
                  {view.items.map((item) => (
                    <span key={item.target.entityId}>
                      <GraphRecordLink
                        node={item.target}
                        disambiguate={ambiguousLabels.has(item.target.label)}
                      />
                    </span>
                  ))}
                </div>
                <Link
                  to="/graph"
                  search={{
                    source: entity,
                    id,
                    view: view.viewKey,
                    mode: "records",
                  }}
                  className="mt-2 inline-block text-link hover:underline"
                >
                  All {view.title.toLowerCase()}
                </Link>
              </div>
            );
          })}
        </div>
      </Section>
    </EntityDisplayImagesProvider>
  );
}
