import { entitySchema } from "@cubby/schemas/entity";
import { entityGraphRootSchema } from "@cubby/schemas/entity-graph";
import { NetworkIcon } from "@phosphor-icons/react/dist/csr/Network";
import { useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entities, isBrowserRoutedEntity } from "~/entity/entities";
import { ConnectedRecordsTable } from "~/entity/entity-detail/connected-records-table";
import { entityMetadata } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import { EntityConnectionContext } from "~/entity/relationships/entity-connection-context";
import { EntityGraphPicker } from "~/entity/relationships/entity-graph-picker";
import { GraphExplorer } from "~/entity/relationships/graph-explorer";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Kbd } from "~/ui/primitives/kbd";

const route = getRouteApi("/_authenticated/graph");

export function GraphPage() {
  const queryClient = useQueryClient();
  const {
    source,
    id,
    view,
    mode,
    selected,
    destination,
    start,
    nativeWorkspace,
  } = route.useSearch();
  const navigate = route.useNavigate();
  const root = useMemo(
    () =>
      entityGraphRootSchema.safeParse({ entityKind: source, entityId: id })
        .data,
    [source, id],
  );
  const metadata = source ? entityMetadata(queryClient, source) : undefined;
  const relation = view?.startsWith("relation:")
    ? metadata?.descriptor.relationships.find(
        (item) => item.key === view.slice(9) && item.cardinality === "many",
      )
    : undefined;
  const curated = view
    ? [
        ...(metadata?.connections.views ?? []),
        ...(metadata?.connections.context ?? []),
      ].find((candidate) => candidate.key === view)
    : undefined;
  const target = relation?.target ?? curated?.target;
  const showRecords =
    mode === "records" || (mode === undefined && Boolean(view));
  const recordsTitle =
    curated?.title ??
    (target && isBrowserRoutedEntity(target)
      ? entities[target].pluralLabel
      : "Connected records");
  const hosted = nativeWorkspace === "connections";
  const pick = (value: { entity: string; id: string }) => {
    const next = entitySchema.safeParse(value.entity).data;
    if (next) void navigate({ search: { source: next, id: value.id } });
  };

  return (
    <Page variant="bare" layout="viewport">
      <div className="flex h-full min-h-0 flex-col bg-background">
        <header className="flex h-9 shrink-0 items-center gap-3 border-b border-border px-3">
          <h1 className={cn("text-base font-semibold", hosted && "sr-only")}>
            Graph
          </h1>
          {root ? (
            <span className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex">
              <span aria-hidden>/</span>
              <RecordPillHost host="prose">
                <EntityRefLink entity={root.entityKind} id={root.entityId} />
              </RecordPillHost>
            </span>
          ) : null}
          <div className="ml-auto flex w-full max-w-xs items-center gap-2">
            <EntityGraphPicker
              placeholder="Switch starting record…"
              onSelect={pick}
            />
          </div>
          {root && target ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void navigate({
                  search: (old) => ({
                    ...old,
                    mode: showRecords ? "map" : "records",
                  }),
                })
              }
            >
              {showRecords ? "Show map" : recordsTitle}
            </Button>
          ) : null}
        </header>

        {root ? (
          <>
            <div className="shrink-0 border-b border-border px-3 py-2">
              <EntityConnectionContext
                showOpenLink={false}
                entity={root.entityKind}
                id={root.entityId}
              />
            </div>
            {showRecords && target && view ? (
              <div className="min-h-0 flex-1 overflow-auto p-3">
                <h2 className="mb-3 text-base font-semibold">{recordsTitle}</h2>
                <ConnectedRecordsTable
                  key={`${root.entityKind}:${root.entityId}:${view}`}
                  source={root.entityKind}
                  sourceId={root.entityId}
                  viewKey={view}
                  target={target}
                />
              </div>
            ) : (
              <GraphExplorer
                fill
                key={`${root.entityKind}:${root.entityId}`}
                root={root}
                initialSelected={selected}
                initialDestination={destination}
                initialPathStart={start}
                onRootChange={(value) =>
                  void navigate({
                    search: { source: value.entityKind, id: value.entityId },
                  })
                }
                onNavigationChange={(state) =>
                  void navigate({
                    search: (old) => ({ ...old, ...state }),
                    replace: true,
                  })
                }
              />
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
            <NetworkIcon className="size-6 text-muted-foreground" aria-hidden />
            <div className="max-w-md space-y-1.5">
              <h2 className="text-base font-semibold">
                Explore your household graph
              </h2>
              <Description>
                Pick any product, purchase, vendor, location, recipe, or project
                to map its connections, trace paths, and open each connected
                view&apos;s records.
              </Description>
            </div>
            <div className="w-full max-w-sm">
              <EntityGraphPicker
                placeholder="Find a starting record…"
                onSelect={pick}
              />
            </div>
            <p className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
              Tip: press <Kbd>/</Kbd> to spotlight records, <Kbd>V</Kbd>/
              <Kbd>H</Kbd> to switch Select/Pan, or <Kbd>L</Kbd> to cycle
              layouts.
            </p>
          </div>
        )}
      </div>
    </Page>
  );
}
