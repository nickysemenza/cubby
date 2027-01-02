import type { Entity } from "@cubby/schemas/entity";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";

/** The overview requests counts; the Relations tab owns its graph items. */
export function EntityRelationshipPreview({
  entity,
  sourceId,
  name,
  onViewAll,
}: {
  entity: Entity;
  sourceId: string;
  name?: string;
  onViewAll: () => void;
}) {
  const query = useQuery(
    entityGraph.graph.queryOptions({
      roots: [{ entityKind: entity, entityId: sourceId }],
      limit: 0,
    }),
  );
  if (query.isPending) return <LoadingLine label="Loading connections…" />;
  if (query.isError)
    return (
      <InlineLoadFailure
        error={query.error}
        title="connections"
        isRetrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  const populated = query.data.branches.filter(
    (branch) => branch.totalCount > 0,
  );
  return (
    <nav
      aria-label={`${name ?? "Record"} relationships`}
      className="border-y border-border py-2"
    >
      <Row wrap gap="sm">
        {populated.slice(0, 3).map((branch) => (
          <Button
            key={branch.relationshipKey}
            variant="ghost"
            size="sm"
            onClick={onViewAll}
          >
            {branch.label}{" "}
            <span className="ml-1 text-muted-foreground tabular-nums">
              {branch.totalCount}
            </span>
          </Button>
        ))}
        {populated.length === 0 && (
          <span className="text-sm text-muted-foreground">
            No linked records.
          </span>
        )}
        {populated.length > 3 && (
          <span className="text-xs text-muted-foreground">
            +{populated.length - 3} more
          </span>
        )}
        <Button size="sm" variant="ghost" onClick={onViewAll}>
          View all
        </Button>
        <Link
          to="/graph"
          search={{ source: entity, id: sourceId }}
          className="text-sm text-link hover:underline"
        >
          Explore graph
        </Link>
      </Row>
    </nav>
  );
}
