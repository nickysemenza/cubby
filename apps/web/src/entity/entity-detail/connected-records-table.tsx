import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import type { Entity } from "@cubby/schemas/entity";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { entities, isBrowserRoutedEntity } from "~/entity/entities";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
  type EntityDisplayImageMap,
} from "~/entity/entity-media/entity-display-images";
import {
  ConnectionPaths,
  connectionRefs,
  ambiguousConnectionLabels,
} from "~/entity/relationships/connection-paths";
import { GraphRecordLink } from "~/entity/relationships/graph-record-content";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import {
  RecordList,
  type RecordListState,
  RecordRow,
} from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";

import {
  relationshipMovementSource,
  RelationshipMovementBadges,
  RelationshipMovementProvider,
} from "./relationship-movement";

const PAGE_SIZE = 20;
type ConnectedItem = ConnectedRecordsOutput["items"][number];

function ConnectionPager({
  page,
  totalCount,
  setPage,
}: {
  page: number;
  totalCount: number;
  setPage: (value: number) => void;
}) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="tabular-nums">
        {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, totalCount)} of{" "}
        {totalCount}
      </span>
      {page > 0 ? (
        <Button variant="ghost" size="sm" onClick={() => setPage(page - 1)}>
          Previous
        </Button>
      ) : null}
      {(page + 1) * PAGE_SIZE < totalCount ? (
        <Button variant="ghost" size="sm" onClick={() => setPage(page + 1)}>
          Next
        </Button>
      ) : null}
    </div>
  );
}

/** One connected record with its shared identity and witnessed explanations. */
function ConnectedRow({
  item,
  movement,
  disambiguate = false,
}: {
  item: ConnectedItem;
  movement: boolean;
  disambiguate?: boolean;
}) {
  return (
    <RecordRow
      primary={
        <>
          <GraphRecordLink node={item.target} disambiguate={disambiguate} />
          {movement ? (
            <RelationshipMovementBadges id={item.target.entityId} />
          ) : null}
        </>
      }
      clip={false}
      facts={[
        {
          id: "via",
          label: "Via",
          value: <ConnectionPaths paths={item.paths} compact />,
        },
      ]}
    />
  );
}

const pluralLabel = (target: Entity) =>
  isBrowserRoutedEntity(target) ? entities[target].pluralLabel : "Records";

const listState = (
  query: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    refetch: () => void;
  },
  rows: number,
): RecordListState =>
  query.isPending
    ? { status: "pending", rows }
    : query.isError
      ? {
          status: "error",
          error: query.error,
          title: "connected records",
          onRetry: query.refetch,
        }
      : { status: "success" };

/** Every row of one connected view, paged; the `/graph` records mode. */
export function ConnectedRecordsTable({
  source,
  sourceId,
  viewKey,
  target,
}: {
  source: Entity;
  sourceId: string;
  viewKey: string;
  target: Entity;
}) {
  const movementSource = relationshipMovementSource(
    source,
    target,
    viewKey.startsWith("relation:") ? viewKey.slice("relation:".length) : "",
  );
  const [page, setPage] = useState(0);
  const query = useQuery(
    entityGraph.connectedRecords.queryOptions({
      source: { entityKind: source, entityId: sourceId },
      viewKey,
      offset: page * PAGE_SIZE,
      limit: PAGE_SIZE,
    }),
  );
  const items = useMemo(() => query.data?.items ?? [], [query.data?.items]);
  const totalCount = query.data?.totalCount ?? 0;
  useEffect(() => {
    if (!query.isSuccess) return;
    const lastPage = Math.max(0, Math.ceil(totalCount / PAGE_SIZE) - 1);
    if (page > lastPage) setPage(lastPage);
  }, [page, query.isSuccess, totalCount]);
  const ambiguous = ambiguousConnectionLabels(items.map((item) => item.target));
  const seededTargetImages = useMemo<EntityDisplayImageMap>(() => {
    const map: EntityDisplayImageMap = {};
    for (const item of items) {
      map[entityDisplayImageKey(item.target)] = item.target.image ?? null;
    }
    return map;
  }, [items]);
  const pathRefs = useMemo(() => connectionRefs(items), [items]);
  return (
    <RelationshipMovementProvider
      source={movementSource}
      recordId={sourceId}
      targetIds={items.map((item) => item.target.entityId)}
      operations={{}}
    >
      <EntityDisplayImagesProvider refs={pathRefs} seeded={seededTargetImages}>
        <RecordList
          // Named like the mobile card lists so record rows read the same.
          aria-label={`${pluralLabel(target)} list`}
          columns={[{ id: "via", label: "Via" }]}
          state={listState(query, 6)}
          empty="No connected records."
          footer={
            totalCount > PAGE_SIZE ? (
              <ConnectionPager
                page={page}
                totalCount={totalCount}
                setPage={setPage}
              />
            ) : null
          }
        >
          {items.map((item) => (
            <ConnectedRow
              key={item.target.entityId}
              item={item}
              movement={movementSource !== null}
              disambiguate={ambiguous.has(item.target.label)}
            />
          ))}
        </RecordList>
      </EntityDisplayImagesProvider>
    </RelationshipMovementProvider>
  );
}
